#!/usr/bin/env node
// Backlink pass: invert the outbound `related` graph into an `inbound` frontmatter
// field on every topic, so an agent can see who points AT a topic, not just where
// it points. Runs over the whole corpus (reads `related`, writes `inbound`).
//
// Bundle-scoped: a bare slug in `related` refers to a topic in the SAME bundle;
// an `alias/slug` entry refers to a topic in the bundle with that alias. Inbound
// entries mirror this — bare for same-bundle sources, `alias/slug` for
// cross-bundle sources. Bundle boundaries come from maps/*.json (each declares
// its `root` dir relative to the corpus root and its `alias`); with no maps the
// whole tree is treated as one bundle (legacy single-bundle behavior). Files
// outside every bundle root (curated domain indexes, README) are left alone.
//
// Idempotent. Invoked automatically at the end of capture.mjs; also runnable alone:
//   node backlinks.mjs <corpusRoot>

import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const toolsDir = dirname(fileURLToPath(import.meta.url));

// slug of a file: folder name for index.md, else basename without .md
const slugOf = (relPath) => {
  const parts = relPath.split(sep);
  const base = parts.at(-1);
  return base === "index.md" ? parts.at(-2) : base.replace(/\.md$/, "");
};

async function walk(dir, files = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, files);
    else if (e.name.endsWith(".md")) files.push(p);
  }
  return files;
}

// split a file into [frontmatterText, body]; null frontmatter if none
function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  return m ? { fm: m[1], rest: text.slice(m[0].length), raw: m[0] } : null;
}

const readArray = (fm, key) => {
  const m = fm.match(new RegExp(`^${key}: (\\[.*\\])\\s*$`, "m"));
  try {
    return m ? JSON.parse(m[1]) : [];
  } catch {
    return [];
  }
};

// bundle roots from maps/: [{root: "pi-server/af-pse", alias: "af-pse"}]
async function loadBundles() {
  const mapsDir = join(toolsDir, "maps");
  const bundles = [];
  let entries;
  try {
    entries = await readdir(mapsDir);
  } catch {
    return bundles;
  }
  for (const f of entries) {
    if (!f.endsWith(".json")) continue;
    const m = JSON.parse(await readFile(join(mapsDir, f), "utf8"));
    bundles.push({ root: m.root.split("/").join(sep), alias: m.alias });
  }
  // Curated field notes (corpus-root notes/) behave as one pseudo-bundle with
  // alias "notes": their `related` targets get `notes/<slug>` inbound entries.
  if (bundles.length) bundles.push({ root: "notes", alias: "notes" });
  return bundles;
}

export async function addBacklinks(rootDir) {
  rootDir = resolve(rootDir);
  const files = await walk(rootDir);
  const bundles = await loadBundles();
  const bundleOf = (rel) => bundles.find((b) => rel === b.root || rel.startsWith(b.root + sep));
  const aliasToRoot = new Map(bundles.map((b) => [b.alias, b.root]));

  // parse every topic; key it by (bundle root, slug)
  const parsed = [];
  let outside = 0;
  for (const f of files) {
    const text = await readFile(f, "utf8");
    const parts = splitFrontmatter(text);
    if (!parts) continue;
    const rel = f.slice(rootDir.length + 1);
    const b = bundles.length ? bundleOf(rel) : { root: "", alias: "" }; // legacy: one implicit bundle
    if (!b) {
      outside++;
      continue;
    }
    parsed.push({ f, bundle: b, slug: slugOf(rel), text, parts, related: readArray(parts.fm, "related") });
  }

  const key = (bundleRoot, slug) => `${bundleRoot}\0${slug}`;

  // invert: inbound[target] = set of source refs (bare or alias/slug, relative to target's bundle)
  const inbound = new Map();
  for (const p of parsed) {
    for (const target of p.related) {
      let tKey;
      if (target.includes("/")) {
        const [alias, slug] = target.split("/");
        const root = aliasToRoot.get(alias);
        if (root === undefined) continue; // target bundle not captured
        tKey = key(root, slug);
      } else {
        if (target === p.slug) continue; // ignore self-links
        tKey = key(p.bundle.root, target);
      }
      if (!inbound.has(tKey)) inbound.set(tKey, new Map());
      inbound.get(tKey).set(`${p.bundle.root}\0${p.slug}`, p);
    }
  }

  let changed = 0;
  for (const p of parsed) {
    const sources = inbound.get(key(p.bundle.root, p.slug)) ?? new Map();
    const list = [...sources.values()]
      .map((s) => (s.bundle.root === p.bundle.root ? s.slug : `${s.bundle.alias}/${s.slug}`))
      .filter((ref) => ref !== p.slug) // self via cross form can't happen, but stay safe
      .sort();
    const line = `inbound: [${[...new Set(list)].map((s) => JSON.stringify(s)).join(", ")}]`;
    let fm = p.parts.fm;
    if (/^inbound: .*$/m.test(fm)) {
      fm = fm.replace(/^inbound: .*$/m, line); // idempotent update
    } else {
      // insert after `related:` (falls back to end of frontmatter)
      fm = /^related: .*$/m.test(fm)
        ? fm.replace(/^(related: .*)$/m, `$1\n${line}`)
        : `${fm}\n${line}`;
    }
    const out = `---\n${fm}\n---\n${p.parts.rest}`;
    if (out !== p.text) {
      await writeFile(p.f, out);
      changed++;
    }
  }
  const withInbound = parsed.filter((p) => inbound.has(key(p.bundle.root, p.slug))).length;
  console.error(
    `Backlinks: ${withInbound}/${parsed.length} topics have inbound links; ${changed} files updated` +
      `${outside ? `; ${outside} files outside any bundle root skipped` : ""}.`,
  );
  return { total: parsed.length, withInbound, changed };
}

// standalone entry
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("backlinks.mjs")) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: node backlinks.mjs <corpusRoot>");
    process.exit(1);
  }
  await addBacklinks(root);
}
