// summaries.mjs — optional pass that adds a one-sentence `summary` to each page's
// frontmatter, right after `title`, using your own API key. Catalog searches then
// match summaries as well as titles. Everything works without it.
//
// Run in a terminal, it asks for the API key (hidden) and keeps it only in memory.
// A key already in the environment, or in .env, is used instead. Settings come
// from the environment or .env (see .env.example):
//   Anthropic          default; optional SUMMARY_MODEL
//   OpenAI-compatible  SUMMARY_MODEL plus OPENAI_BASE_URL and/or OPENAI_API_KEY
//                      (OpenAI, OpenRouter, Ollama, LM Studio, ...)
// OPENAI_BASE_URL (or SUMMARY_PROVIDER=openai) selects the OpenAI-compatible service.
//
// Only pages without a summary are processed, so a stopped run resumes. Pages that
// gain nothing get none: stubs, release notes, generated indexes, and pages with
// under MIN_PROSE characters of prose.
//
//   summaries [--only <path part>] [--limit N] [--dry-run] [--yes] [--force]
//             [--batch N] [--concurrency N] [--model <id>]

import { readdir, readFile, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ANTHROPIC_MODEL = "claude-haiku-5-5";
// No per-call tax on the API, so batch size only trades request count against parse
// reliability; 20 keeps each response short and every line easy to recover.
const BATCH = 20; // pages per API call
const CONCURRENCY = 6; // parallel requests
const MIN_PROSE = 120; // chars of cleaned prose below which a leaf is "contentless"
const MAX_INPUT = 2500; // chars of cleaned body sent per page (intro usually suffices)

// ---- frontmatter + body helpers (shared with verify.mjs) ----------------

export function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  return m ? { fm: m[1], body: text.slice(m[0].length) } : null;
}

// Reduce markdown body to lean, model-friendly prose: drop code, unwrap links,
// strip line-leading markers and stray emphasis, collapse whitespace. Used both
// to measure prose length (contentless check) and to build model input.
export function cleanProse(body) {
  return body
    .replace(/^```[\s\S]*?^```[ \t]*$/gm, " ") // fenced code blocks
    .replace(/`[^`\n]*`/g, " ") // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, "$1") // [[slug|text]] -> text
    .replace(/\[\[([^\]]*)\]\]/g, "$1") // [[slug]] -> slug
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url) -> text
    .replace(/^[ \t]*[#>|*+-]+[ \t]*/gm, "") // line-leading md / table markers
    .replace(/[*_`#]/g, "") // stray emphasis/code marks
    .replace(/\s+/g, " ")
    .trim();
}

// Return an OMIT reason (string) or null if the page should get a model summary.
export function summaryExempt(title, body, captureStatus) {
  if (captureStatus === "pending") return "stub";
  if (/release notes/i.test(title)) return "release-notes";
  const t = body.trimStart();
  if (t.startsWith("Sections:") || t.startsWith("Top-level sections of this bundle:"))
    return "generated-index";
  if (cleanProse(body).length < MIN_PROSE) return "contentless";
  return null;
}

// ---- main ---------------------------------------------------------------

const titleOf = (fm) => fm.match(/^title: "(.*)"$/m)?.[1] ?? "";
const statusOf = (fm) => fm.match(/^capture_status: "(.*)"$/m)?.[1] ?? "";
const hasSummary = (fm) => /^summary: /m.test(fm);

async function walk(dir, files = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, files);
    else if (e.name.endsWith(".md")) files.push(p);
  }
  return files;
}

const SYSTEM = `You write one-sentence summaries of pages in the AVEVA PI System documentation. An agent searches the summaries by keyword to decide which pages to read, so a good summary holds the words someone would search for.

For each page, write one sentence of at most 25 words saying what it covers:
- Name the specific things it documents (tasks, settings, options, tools, commands, functions, error messages) in the page's own terms. Add to the title rather than repeat it.
- Start with the subject, or "Steps to" for a procedure; not "This page", "Explains", "Describes" or "Introduces". Present tense, plain text, no markdown.
- Use only what the text says; never add features or facts.
- Don't name the product or version; the page's location already shows them.
- For a page that mostly links to sub-topics, say what the section covers and name its main sub-topics.

Each page comes with its location in the docs, its title and its text, which may be cut short.
Reply with exactly one line per page, "<number>. <summary>", and nothing else.`;

function buildPrompt(items) {
  return items
    .map((it) => `--- Page ${it.n} ---\nLocation: ${it.loc}\nTitle: ${it.title}\nText: ${it.prose}`)
    .join("\n\n");
}

// ---- providers -----------------------------------------------------------
// In order: an OpenAI-compatible service if .env names one; the Anthropic API if a
// key is already in the environment; Claude Code's own sign-in if it's installed
// and signed in (no key needed); otherwise the Anthropic API with a key typed in
// when asked and never saved (see askHidden).
function pickProvider(modelArg) {
  const env = process.env;
  // An OPENAI_API_KEY set for other tools doesn't switch services; a base URL does.
  const want =
    env.SUMMARY_PROVIDER ||
    (env.OPENAI_BASE_URL ? "openai" : env.ANTHROPIC_API_KEY ? "anthropic" : claudeSignedIn() ? "claude" : "anthropic");
  if (want === "claude")
    return { name: "Claude Code", model: modelArg ?? (env.SUMMARY_MODEL || "haiku"), call: callClaudeCode, keyOptional: true, plan: true };
  const model = modelArg ?? (env.SUMMARY_MODEL || (want === "anthropic" ? ANTHROPIC_MODEL : ""));
  if (want === "openai") {
    if (!model) throw new Error("Set SUMMARY_MODEL in .env to the model your OpenAI-compatible service should use.");
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(env.OPENAI_BASE_URL ?? "");
    return { name: env.OPENAI_BASE_URL || "OpenAI", model, call: callOpenAI, keyVar: "OPENAI_API_KEY", keyOptional: local };
  }
  return { name: "Anthropic", model, call: callAnthropic, keyVar: "ANTHROPIC_API_KEY", keyOptional: false };
}

// Rough cost, for list prices we know (per million input / output tokens).
const PRICES = { "claude-haiku-5-5": [0.1, 0.5] };

// Read a line from the terminal without echoing it, so a pasted key never shows
// on screen, in shell history or in a file.
function askHidden(prompt) {
  const { stdin, stdout } = process;
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((done) => {
    let s = "";
    const finish = (v) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      done(v);
    };
    const onData = (chunk) => {
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, "")) { // bracketed-paste markers
        if (ch === "\r" || ch === "\n") return finish(s.trim());
        if (ch === "\x03") return finish(null); // Ctrl+C
        if (ch === "\x7f" || ch === "\b") s = s.slice(0, -1);
        else if (ch >= " ") s += ch;
      }
    };
    stdin.on("data", onData);
  });
}

// POST with retries on network errors, rate limits and server errors. A rejected
// key or unknown model fails every request, so those errors are marked fatal.
async function post(url, headers, body) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (attempt >= 3) throw e;
    }
    if (res?.ok) return res.json();
    if (res && ((res.status !== 429 && res.status < 500) || attempt >= 5)) {
      const text = (await res.text()).slice(0, 300);
      const err = new Error(`API ${res.status}: ${text}`);
      err.fatal = [401, 403, 404].includes(res.status) || /credit balance/i.test(text);
      throw err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

// Current Claude models think by default, and thinking counts toward max_tokens:
// low effort, plenty of room, and read text blocks by type.
async function callAnthropic(content, model) {
  const body = { model, max_tokens: 8000, system: SYSTEM, messages: [{ role: "user", content }] };
  if (!/haiku-4-5|sonnet-4-5/.test(model)) body.output_config = { effort: "low" };
  // Always the real API: an ANTHROPIC_BASE_URL set by some other tool must not
  // receive the key typed in here.
  const j = await post(`${process.env.PI_SUMMARIES_ANTHROPIC_API ?? "https://api.anthropic.com"}/v1/messages`, // override is for tests
    { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" }, body);
  if (j.stop_reason === "refusal") throw new Error("the model declined this batch");
  return (j.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

// ---- Claude Code's own sign-in -------------------------------------------
// `claude -p` with our system prompt in place of Claude Code's and no tools adds
// only ~800 tokens per call. It runs from the temp folder with Claude Code's own
// session variables removed, so it acts like a fresh terminal: when an agent runs
// this from inside Claude Code, the child uses the user's sign-in, not the host's.
const win = process.platform === "win32";
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k)));
const quote = (s) => (win ? `"${s}"` : `'${s.replaceAll("'", `'\\''`)}'`);

function claudeSignedIn() {
  const r = spawnSync("claude auth status", { shell: true, encoding: "utf8", env: childEnv(), cwd: tmpdir(), timeout: 30000 });
  try {
    return JSON.parse(r.stdout).loggedIn === true;
  } catch {
    return false; // not installed, or too old to have `auth status`
  }
}

let systemFile;
function callClaudeCode(content, model) {
  if (!systemFile) {
    systemFile = join(mkdtempSync(join(tmpdir(), "pik-")), "system.txt");
    writeFileSync(systemFile, SYSTEM);
  }
  const cmd = ["claude -p --model", quote(model), "--effort low --system-prompt-file", quote(systemFile),
    "--tools", win ? '""' : "''", "--strict-mcp-config --disable-slash-commands --no-session-persistence --output-format json"].join(" ");
  return new Promise((done, fail) => {
    const child = spawn(cmd, { shell: true, env: childEnv(), cwd: tmpdir() });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.on("error", fail);
    child.on("close", () => {
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return fail(new Error(`claude -p gave no result: ${out.slice(0, 300)}`));
      }
      if (!j.is_error) return done(j.result ?? "");
      const err = new Error(`Claude Code: ${String(j.result).slice(0, 300)}`);
      // a usage limit or a lost sign-in fails every call until it's fixed
      err.fatal = /limit|authenticat|log ?in|sign ?in/i.test(String(j.result));
      fail(err);
    });
    const timer = setTimeout(() => child.kill(), 5 * 60e3); // a hung call fails, then a re-run retries it
    child.on("close", () => clearTimeout(timer));
    child.stdin.end(content);
  });
}

async function callOpenAI(content, model) {
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const headers = process.env.OPENAI_API_KEY ? { authorization: `Bearer ${process.env.OPENAI_API_KEY}` } : {};
  const j = await post(`${base}/chat/completions`, headers, {
    model,
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content }],
  });
  return j.choices?.[0]?.message?.content ?? "";
}

// parse "<n>. <summary>" lines into Map(n -> summary), dropping stray quotes or
// markdown emphasis around the sentence
function parseResponse(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\.\s+(.*\S)\s*$/);
    const s = m?.[2].replace(/^["*_\s]+|["*_\s]+$/g, "");
    if (s) out.set(Number(m[1]), s);
  }
  return out;
}

// summarize one batch; returns Map(item.n -> summary). Retries any missing item
// individually once so a single dropped/garbled line doesn't lose the batch.
async function summarizeBatch(items, provider) {
  const ask = async (xs) => parseResponse(await provider.call(buildPrompt(xs), provider.model));
  const res = await ask(items);
  const summaries = new Map();
  for (const it of items) if (res.has(it.n)) summaries.set(it.n, res.get(it.n));
  // Zero parsed lines = systemic (usage limit hit, or error text), not a single
  // dropped line — return early so we don't thrash the per-item retries below, and
  // let the caller's circuit-breaker react to the empty batch.
  if (summaries.size === 0) return summaries;
  const missing = items.filter((it) => !summaries.has(it.n));
  for (const it of missing) {
    try {
      const single = await ask([{ ...it, n: 1 }]);
      if (single.has(1)) summaries.set(it.n, single.get(1));
    } catch (e) {
      console.error(`  ! retry failed for ${it.file}: ${e.message}`);
    }
  }
  return summaries;
}

async function main() {
  const args = process.argv.slice(2);
  const root = args[0] && !args[0].startsWith("--") ? resolve(args[0]) : undefined;
  const flag = (name) => args.includes(name);
  const val = (name, d) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  if (!root) {
    console.error("usage: node summaries.mjs <corpusRoot> [--only <path part>] [--limit N] [--dry-run] [--yes] [--force]");
    process.exit(1);
  }
  const only = val("--only", null);
  const force = flag("--force");
  const dryRun = flag("--dry-run");
  const batchSize = Number(val("--batch", BATCH));
  const limit = Number(val("--limit", 0)) || Infinity; // cap eligible (for test runs)

  const files = (await walk(root)).filter((f) => !only || f.slice(root.length + 1).replaceAll("\\", "/").includes(only));

  const eligible = []; // {file, n, title, prose}
  const omit = new Map(); // reason -> count
  let already = 0;
  let noFm = 0;

  for (const file of files) {
    const text = await readFile(file, "utf8");
    const parts = splitFrontmatter(text);
    if (!parts) {
      noFm++;
      continue;
    } // curated files (README, domain indexes)
    if (/^kind: "note"$/m.test(parts.fm)) continue; // field notes are hand-written
    if (!force && hasSummary(parts.fm)) {
      already++;
      continue;
    }
    const title = titleOf(parts.fm);
    const reason = summaryExempt(title, parts.body, statusOf(parts.fm));
    if (reason) {
      omit.set(reason, (omit.get(reason) ?? 0) + 1);
      continue;
    }
    const loc = file.slice(root.length + 1).replaceAll("\\", "/").replace(/\.md$/, "");
    eligible.push({ file, loc, title, prose: cleanProse(parts.body).slice(0, MAX_INPUT) });
  }

  console.error(
    `Scanned ${files.length} files: ${eligible.length} without a summary, ${already} already have one, ` +
      `${noFm} curated (no frontmatter). Omitted: ${[...omit].map(([r, c]) => `${r}=${c}`).join(", ") || "none"}.`,
  );

  if (dryRun) {
    console.error("--dry-run: no model calls, no writes. Sample of pages that would be summarized:");
    for (const it of eligible.slice(0, 12)) console.error(`  ${it.file.slice(root.length + 1)}`);
    return;
  }
  if (limit !== Infinity) eligible.length = Math.min(eligible.length, limit);
  if (!eligible.length) return;

  let provider;
  try {
    provider = pickProvider(val("--model", undefined));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
    return;
  }
  // say what will be sent, and to whom, before spending anything
  const chars = eligible.reduce((n, it) => n + it.loc.length + it.title.length + it.prose.length + 40, 0);
  const tokens = (n) => (n < 1e5 ? `${Math.ceil(n / 1e3)}K` : `${(n / 1e6).toFixed(1)}M`);
  const calls = Math.ceil(eligible.length / batchSize);
  const inTok = chars / 2.5 + calls * (provider.plan ? 1200 : 450); // current Claude tokenizers: ~2.5 chars/token
  const outTok = eligible.length * 60;
  const price = PRICES[provider.model];
  const usd = price && (inTok * price[0] + outTok * price[1]) / 1e6;
  const cost = price ? `, ${usd < 0.01 ? "under 1 cent" : `about $${usd.toFixed(2)}`} at list prices` : "";
  const billing = provider.plan
    ? `It uses your Claude sign-in and counts toward your plan's usage limits; no API key needed. If it hits a limit, run it again later.`
    : `Billed to your API key.`;
  console.log(
    `${eligible.length} pages to ${provider.name} (${provider.model}) in ${calls} request${calls > 1 ? "s" : ""}: very roughly ` +
      `${tokens(inTok)} input and ${tokens(outTok)} output tokens${cost}. ${billing} ` +
      `Page text leaves this computer.`,
  );
  const workers = Number(val("--concurrency", provider.plan ? 3 : CONCURRENCY)); // each claude -p is a process

  // The key: from the environment if set there, otherwise typed in now and kept
  // only in memory. Without a terminal to type it in, say how to run it in one.
  const needKey = !process.env[provider.keyVar] && !provider.keyOptional;
  if (!process.stdin.isTTY && (needKey || !flag("--yes"))) {
    if (needKey) {
      const cmd = process.platform === "win32" ? "powershell -ExecutionPolicy Bypass -File setup.ps1" : "sh setup.sh";
      const rest = args.slice(1).filter((a) => a !== "--yes").join(" ");
      console.log(`To go ahead, run this in your own terminal, in the kit's folder. It asks for your API key and doesn't save it:\n  ${cmd} summaries${rest ? " " + rest : ""}`);
    } else console.log("Run again with --yes to go ahead.");
    return;
  }
  if (!flag("--yes")) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("Go ahead? [y/N] ");
    rl.close();
    if (!/^y/i.test(answer)) return;
  }
  if (provider.keyVar && process.stdin.isTTY && !process.env[provider.keyVar]) {
    const what = provider.keyOptional ? "API key, or just Enter if it needs none" : `${provider.name} API key`;
    const key = await askHidden(`Paste your ${what} (hidden, not saved): `);
    if (key === null || (!key && !provider.keyOptional)) return;
    if (key) process.env[provider.keyVar] = key;
  }

  // batch, then run batches through a small concurrency pool
  const batches = [];
  for (let i = 0; i < eligible.length; i += batchSize) {
    batches.push(eligible.slice(i, i + batchSize).map((it, j) => ({ ...it, n: j + 1 })));
  }

  // Circuit-breaker: a run spanning a usage-limit boundary starts failing every
  // call. Abort after a streak of unproductive batches (a genuine limit empties all
  // in-flight workers fast) rather than grinding through hundreds of dead calls.
  // Fill-missing makes the next run resume cleanly, so aborting loses nothing.
  const ABORT_STREAK = 6;
  let done = 0;
  let written = 0;
  let next = 0;
  let emptyStreak = 0;
  let aborted = false;
  async function worker() {
    while (next < batches.length && !aborted) {
      const batch = batches[next++];
      let summaries = new Map();
      try {
        summaries = await summarizeBatch(batch, provider);
      } catch (e) {
        if (e.fatal) {
          if (!aborted) console.error(`  ! ${e.message}\n  Stopping: every request would fail the same way.`);
          aborted = true;
          break;
        }
        console.error(`  ! batch failed (${batch.length} pages): ${e.message}`);
      }
      let batchWritten = 0;
      for (const it of batch) {
        const summary = summaries.get(it.n);
        if (!summary) continue; // unfilled -> next run picks it up
        const text = await readFile(it.file, "utf8");
        const parts = splitFrontmatter(text);
        if (!parts) continue;
        let fm = parts.fm;
        const line = `summary: ${JSON.stringify(summary)}`;
        if (/^summary: .*$/m.test(fm)) fm = fm.replace(/^summary: .*$/m, () => line);
        else fm = fm.replace(/^title: .*$/m, (t) => `${t}\n${line}`);
        await writeFile(it.file, `---\n${fm}\n---\n${parts.body}`);
        written++;
        batchWritten++;
      }
      done++;
      if (batchWritten === 0) {
        if (++emptyStreak >= ABORT_STREAK && !aborted) {
          aborted = true;
          console.error(`  ! ${ABORT_STREAK} consecutive empty batches — assuming usage limit; stopping. Re-run to resume.`);
        }
      } else {
        emptyStreak = 0;
        console.error(`  ...${done}/${batches.length} batches (${written} summaries written)`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, batches.length) }, worker));
  console.error(
    `${aborted ? "Aborted" : "Done"}: ${written} summaries written; ${eligible.length - written} left for a re-run.`,
  );
  if (keysFromFile.has(provider.keyVar))
    console.log("Your API key is stored in plain text in .env. Delete it from there unless you'll run this again soon.");
}

let keysFromFile = new Set(); // which keys came from .env, not the environment

// standalone entry only; realpath because the path may go through a symlink
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const before = new Set(Object.keys(process.env));
  try {
    process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch {} // no .env file
  keysFromFile = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter((k) => process.env[k] && !before.has(k)));
  await main();
}
