// build.mjs — what setup.ps1 and setup.sh run.
//
//   build      capture every manual in bundles.json that isn't captured yet
//   update     re-capture manuals AVEVA has re-published since they were captured,
//              keeping summaries of unchanged pages (--all: every manual)
//   summaries  write one-line summaries with your own API key (optional)
//   verify     check links, tables and frontmatter
//   graph      the corpus as a 3D graph you can watch your agent search (see viz/graph.mjs)
//
// Options for build/update: --only <alias,alias> (a few manuals, for testing),
// --no-skill (don't install the agent skill).
//
// Each manual is captured into tools/state/staging and moved into place only
// when complete, so an interrupted run never leaves a half-written manual.
// Running again continues where it stopped.

import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { resolveCrosslinks } from "./crosslinks.mjs";
import { addBacklinks } from "./backlinks.mjs";
import { writeCatalogs } from "./catalog.mjs";
import { splitFrontmatter } from "./summaries.mjs";
import { API, NotFoundError, RobotsError, checkRobots, getJSONPatiently, patiently, refused } from "./http.mjs";

const tools = dirname(fileURLToPath(import.meta.url));
const repo = resolve(tools, "..");
const corpus = join(repo, "pi-knowledge");
const maps = join(tools, "maps");
const state = join(tools, "state");
const staging = join(state, "staging");
const pendingFile = join(state, "pending.json"); // manuals an unfinished update still owes
const cacheFile = join(state, "summaries.json"); // sha1(title + body) -> summary, harvested before replacement

const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("--") ? args.shift() : "build";
const flag = (n) => args.includes(n);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);

const exists = (p) => stat(p).then(() => true, () => false);
const readJSON = async (p, fallback) => ((await exists(p)) ? JSON.parse(await readFile(p, "utf8")) : fallback);
const node = (script, ...a) =>
  spawnSync(process.execPath, [join(tools, script), ...a], { stdio: "inherit" }).status ?? 1;

async function walk(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

// Windows briefly locks fresh files (antivirus, indexing, sync): retry, then copy.
async function move(from, to) {
  await mkdir(dirname(to), { recursive: true });
  for (let i = 0; i < 5; i++) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (!["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  await cp(from, to, { recursive: true });
  await rm(from, { recursive: true, force: true, maxRetries: 5 });
}

// ---- summaries survive re-capture: page text unchanged -> same summary --------
const titleOf = (fm) => fm.match(/^title: (.*)$/m)?.[1] ?? "";
const summaryOf = (fm) => fm.match(/^summary: (.*)$/m)?.[1];
const keyOf = (p) => createHash("sha1").update(`${titleOf(p.fm)}\0${p.body}`).digest("hex");

async function harvestSummaries(dir) {
  const cache = await readJSON(cacheFile, {});
  for (const f of await walk(dir)) {
    const p = splitFrontmatter(await readFile(f, "utf8"));
    const s = p && summaryOf(p.fm);
    if (s && !/^kind: "note"$/m.test(p.fm)) cache[keyOf(p)] = s;
  }
  await mkdir(state, { recursive: true });
  await writeFile(cacheFile, JSON.stringify(cache));
}

async function restoreSummaries() {
  const cache = await readJSON(cacheFile, null);
  if (!cache) return;
  let n = 0;
  for (const f of await walk(corpus)) {
    const p = splitFrontmatter(await readFile(f, "utf8"));
    if (!p || summaryOf(p.fm)) continue;
    const s = cache[keyOf(p)];
    if (!s) continue;
    const fm = p.fm.replace(/^title: .*$/m, (t) => `${t}\nsummary: ${s}`);
    await writeFile(f, `---\n${fm}\n---\n${p.body}`);
    n++;
  }
  console.log(`Summaries kept for ${n} unchanged pages.`);
}

// ---- capture ----------------------------------------------------------------
async function capture(b) {
  await rm(staging, { recursive: true, force: true, maxRetries: 5 });
  await mkdir(staging, { recursive: true });
  const newMap = join(staging, "map.json");
  const status = node(
    "capture.mjs", b.id, "--out", join(staging, "corpus"), "--domain", b.domain, "--alias", b.alias,
    "--title", b.title, "--map-out", newMap, ...(b.graftOrphans ? ["--graft-orphans"] : []),
  );
  if (status !== 0) return { status };
  const live = join(corpus, b.domain, b.alias);
  const map = join(maps, `${b.id}.json`);
  const m = await readJSON(newMap);
  const failed = m.failedPages ?? [];
  const old = await readJSON(map, null);
  // never replace a complete copy with one that has holes, or install an empty one
  if (failed.length && ((old && !old.failedPages?.length && (await exists(live))) || failed.length >= Object.keys(m.idToSlug).length))
    return { status: 0, failed, kept: Boolean(old) };
  await rm(map, { force: true }); // no map = not captured, so a crash mid-swap is simply redone
  if (await exists(live)) {
    await harvestSummaries(live);
    await rm(live, { recursive: true, force: true, maxRetries: 5 });
  }
  await move(join(staging, "corpus", b.domain, b.alias), live);
  await move(newMap, map);
  await rm(staging, { recursive: true, force: true, maxRetries: 5 });
  return { status: 0, failed };
}

const UNREACHABLE =
  "\nStopped: the docs site can't be reached. Check the connection, then run setup again; it continues where it stopped.\n" +
  "Behind a company proxy? Set HTTPS_PROXY (for example http://proxy.example.com:8080) and run setup again.";
const REFUSED =
  "\nStopped: the docs site is refusing requests from setup, so it stopped rather than keep asking. What you already have is kept.\n" +
  "Try again in a few hours; setup continues where it stopped. If it keeps happening, please open an issue on GitHub.";
const stopped = (e) => (e instanceof RobotsError ? robotsMessage(e) : `  ! ${e.message}${refused(e) ? REFUSED : UNREACHABLE}`);
const robotsOK = () => checkRobots().catch((e) => patiently(checkRobots, e));

// Manuals published on or after the day they were captured. One small request
// each; no date, or no record of the manual, counts as published.
async function republished(bundles) {
  const ids = [];
  for (const b of bundles) {
    const m = await readJSON(join(maps, `${b.id}.json`), null);
    if (!m) continue; // not captured yet: build captures it anyway
    const meta = await getJSONPatiently(`${API}/api/bundle/${b.id}`).catch((e) => {
      if (e instanceof NotFoundError) return null;
      throw e;
    });
    const published = meta?.bundle?.dates?.["Added on"]?.slice(0, 10);
    if (!published || published >= m.capturedAt) ids.push(b.id);
  }
  return ids;
}

async function build(update) {
  const all = JSON.parse(await readFile(join(repo, "bundles.json"), "utf8"));
  const only = opt("--only")?.split(",");
  const unknown = only?.filter((a) => !all.some((b) => b.alias === a));
  if (unknown?.length) return fail(`Unknown manual: ${unknown.join(", ")}. Aliases are listed in bundles.json.`);
  const bundles = only ? all.filter((b) => only.includes(b.alias)) : all;

  await mkdir(maps, { recursive: true });
  await mkdir(state, { recursive: true });
  let owed = new Set(await readJSON(pendingFile, []));
  let checked = false;
  if (update && flag("--all")) owed = new Set([...owed, ...bundles.map((b) => b.id)]);
  else if (update && !owed.size) {
    try {
      await robotsOK();
      console.log("Checking which manuals have been re-published ...");
      owed = new Set(await republished(bundles));
      checked = true;
    } catch (e) {
      return fail(stopped(e));
    }
  }
  const todo = [];
  for (const b of bundles) {
    const m = await readJSON(join(maps, `${b.id}.json`), null);
    const done = m && !m.failedPages?.length && (await exists(join(corpus, b.domain, b.alias)));
    if (!done || owed.has(b.id)) todo.push(b);
  }
  const savePending = () => writeFile(pendingFile, JSON.stringify([...owed]));
  await savePending();

  console.log(
    todo.length ? `${todo.length} of ${bundles.length} manuals to capture.`
      : checked ? "No manual has been re-published since it was captured." : "Every manual is already captured.",
  );
  if (todo.length) {
    try {
      await robotsOK();
    } catch (e) {
      return fail(stopped(e));
    }
  }
  const problems = [];
  let stop = null; // UNREACHABLE or REFUSED
  for (const [i, b] of todo.entries()) {
    console.log(`\n[${i + 1}/${todo.length}] ${b.title}`);
    const r = await capture(b);
    if (r.status === 2 || r.status === 3) {
      stop = r.status === 3 ? REFUSED : UNREACHABLE;
      break;
    }
    if (r.status !== 0) {
      problems.push(`${b.title}: capture failed`);
      continue;
    }
    if (r.failed.length) problems.push(`${b.title}: ${r.failed.length} pages could not be fetched${r.kept ? "; the previous copy was kept" : ""}`);
    else owed.delete(b.id);
    await savePending();
  }
  await rm(staging, { recursive: true, force: true, maxRetries: 5 });

  if ((await readdir(maps)).length) {
    console.log("\nLinking, cataloging and checking ...");
    const { filesChanged } = await resolveCrosslinks(corpus);
    if (!filesChanged) await addBacklinks(corpus); // crosslinks runs it otherwise
    await restoreSummaries();
    await writeCatalogs(corpus);
    if (node("verify.mjs", corpus) !== 0)
      console.log("The corpus is usable, but the check above found problems. A docs change may need a converter fix.");
    await warnLongPaths();
  }
  if (stop) return fail(stop);
  if (!flag("--no-skill")) await installSkill();
  if (problems.length) return fail(`\nIncomplete:\n  ${problems.join("\n  ")}\nRun setup again to retry these.`);
  console.log(`\nDone. Corpus: ${corpus}`);
  console.log("Optional: one-line summaries make search better. See \"Summaries\" in README.md.");
}

async function warnLongPaths() {
  if (process.platform !== "win32") return;
  const r = spawnSync("reg", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"], { encoding: "utf8" });
  if (/0x1\b/.test(r.stdout ?? "")) return;
  const n = (await walk(corpus)).filter((f) => f.length >= 260).length;
  if (n)
    console.log(
      `Note: ${n} files have paths of 260+ characters and Windows long paths are off on this PC, so some programs can't open them.\n` +
        "Enable long paths, or move this folder closer to the drive root (for example C:\\pik) and run setup again.",
    );
}

// ---- agent skill --------------------------------------------------------------
const MARK = "<!-- installed by pi-knowledge-kit";
async function installSkill() {
  const home = homedir();
  const targets = [];
  if (await exists(join(home, ".claude"))) targets.push(join(home, ".claude", "skills"));
  if ((await exists(join(home, ".codex"))) || (await exists(join(home, ".agents")))) targets.push(join(home, ".agents", "skills"));
  if (!targets.length) return console.log("No Claude Code or Codex folder found, so no skill was installed. Open this folder in your agent instead.");
  const text = (await readFile(join(repo, "skill", "SKILL.md"), "utf8")).replaceAll("{{CORPUS}}", () => corpus);
  for (const t of targets) {
    const file = join(t, "pi-knowledge", "SKILL.md");
    if (await exists(file)) {
      const old = await readFile(file, "utf8");
      if (old === text) continue;
      const oldCorpus = old.match(/^Corpus root: `(.*)`$/m)?.[1];
      if (!old.includes(MARK) || (oldCorpus !== corpus && oldCorpus && (await exists(oldCorpus)))) {
        console.log(`Skill left alone: ${file} already exists and points elsewhere. Delete it and run setup again to replace it.`);
        continue;
      }
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    console.log(`Skill installed: ${file}`);
  }
}

const robotsMessage = (e) =>
  `Stopped: ${e.message}.\nAVEVA has asked automated tools not to fetch these pages, so nothing was captured. What you already have is untouched.`;

function fail(msg) {
  console.error(msg);
  process.exitCode = 1;
}

if (command === "build" || command === "update") await build(command === "update");
else if (command === "verify") process.exitCode = node("verify.mjs", corpus);
else if (command === "graph")
  process.exitCode = spawnSync(process.execPath, [join(repo, "viz", "graph.mjs"), ...args], { stdio: "inherit" }).status ?? 1;
else if (command === "summaries") {
  const from = opt("--import"); // reuse summaries from another copy of the corpus
  if (from) {
    if (!(await exists(resolve(from)))) fail(`Not found: ${from}`);
    else {
      await harvestSummaries(resolve(from));
      await restoreSummaries();
      await writeCatalogs(corpus);
    }
  } else {
    process.exitCode = node("summaries.mjs", corpus, ...args);
    if (!process.exitCode) await writeCatalogs(corpus);
  }
} else fail(`Unknown command "${command}". Use: build, update, summaries, verify or graph.`);
