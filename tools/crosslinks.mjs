#!/usr/bin/env node
// Cross-bundle link post-pass. Run after any batch of captures.
//
// Two link shapes get upgraded to wiki links when their target bundle is captured
// (maps/*.json):
//   1. `[text](aveva:bundleId/pageId)` — capture-time leftovers: the anchor had
//      data-navpath but its bundle wasn't captured yet.
//   2. `[text](https://docs[-be].aveva.com/bundle/{id}/page/{pid}.html...)` —
//      cross-bundle links in source bodies are plain hrefs (only same-bundle
//      links carry data-navpath). The {id} here is often a LEGACY bundle id
//      (pre-rename: pi-server-install, pi-server-da-smt-f, ...); page ids are
//      stable across renames, so LEGACY_IDS maps them onto captured bundles.
//
// Rewrites to [[alias/slug|text]] (bare [[slug|text]] when the target is the
// file's own bundle), appends targets to `related`, then re-runs the backlink
// pass if anything changed. Inside table rows the wiki separator is emitted as
// `\|` (a bare pipe would split the cell). Idempotent. Unresolvable links stay
// put: aveva: ones are reported per bundle (the what-to-capture-next signal);
// plain URLs stay browsable and are left silently unless --report-urls.
//
//   node crosslinks.mjs <corpusRoot>

import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { addBacklinks } from "./backlinks.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));

const canonical = (id) => id.replace(/_\d+(\.html)$/, "$1");

// legacy / alternate bundle ids seen in link hrefs -> captured bundle ids.
// (f and l variants share page ids; l links are NOT mapped — they deliberately
// point at the 2018 docs, so they stay as browsable URLs.)
const LEGACY_IDS = {
  "pi-server-install": "pi-server-f-install",
  "pi-server-install-f": "pi-server-f-install",
  "pi-server-af-pse": "pi-server-f-af-pse",
  "pi-server-af-analytics": "pi-server-f-af-analytics",
  "pi-server-af-analytics-f": "pi-server-f-af-analytics",
  "pi-server-af-install": "pi-server-f-af-install",
  "pi-server-da-admin": "pi-server-s-da-admin",
  "pi-server-da-reference": "pi-server-s-da-reference",
  "pi-server-da-smt": "pi-server-f-da-smt",
  "pi-server-da-smt-f": "pi-server-f-da-smt",
  "pi-server-buf-ha": "pi-server-s-buf-ha",
  "pi-server-builder": "pi-server-f-builder",
  "pi-server-topologies": "pi-server-f-topologies",
};

async function walk(dir, files = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, files);
    else if (e.name.endsWith(".md")) files.push(p);
  }
  return files;
}

export async function resolveCrosslinks(rootDir) {
  rootDir = resolve(rootDir);
  // load all bundle maps
  const maps = new Map(); // bundleId -> {alias, root, idToSlug}
  for (const f of await readdir(join(toolsDir, "maps"))) {
    if (!f.endsWith(".json")) continue;
    const m = JSON.parse(await readFile(join(toolsDir, "maps", f), "utf8"));
    maps.set(m.bundleId, m);
  }
  const mapFor = (bId) => maps.get(bId) ?? maps.get(LEGACY_IDS[bId]);

  const files = await walk(rootDir);
  let filesChanged = 0;
  let rewritten = 0;
  const unresolved = new Map(); // bundleId -> count (aveva: only)

  for (const f of files) {
    const text = await readFile(f, "utf8");
    if (!text.startsWith("---\n")) continue; // curated / README: no captured links
    const rel = f.slice(rootDir.length + 1);
    const ownRoot = [...maps.values()].find((m) => {
      const r = m.root.split("/").join(sep);
      return rel === r || rel.startsWith(r + sep);
    })?.root;

    const newTargets = new Set();
    // resolve one (bundleId, pageId, label) to a wiki link, or null
    const wiki = (bId, pageId, label, inTable) => {
      const m = mapFor(bId);
      const slug = m?.idToSlug[canonical(pageId)];
      if (!slug) return null;
      const target = m.root === ownRoot ? slug : `${m.alias}/${slug}`;
      newTargets.add(target);
      rewritten++;
      return `[[${target}${label ? (inTable ? "\\|" : "|") + label : ""}]]`;
    };

    const out = text
      .split("\n")
      .map((line) => {
        const inTable = /^\s*\|/.test(line);
        return line
          .replace(/\[([^\]]*)\]\(aveva:([^/)]+)\/([^)]+)\)/g, (whole, label, bId, pageId) => {
            const w = wiki(bId, pageId, label, inTable);
            if (!w) unresolved.set(bId, (unresolved.get(bId) ?? 0) + 1);
            return w ?? whole;
          })
          .replace(
            // page ids: numeric (DITA/Author-it, .html) or Sandcastle filenames
            // like M_OSIsoft_AF_x_2.htm, possibly with an html/ path prefix
            /\[([^\]]*)\]\(https:\/\/docs(?:-be)?\.aveva\.com\/bundle\/([a-z0-9.-]+)\/page\/([\w./-]+?\.html?)[^)]*\)/g,
            (whole, label, bId, pageId) => wiki(bId, pageId, label, inTable) ?? whole,
          );
      })
      .join("\n");

    if (out === text) continue;
    // append newly resolved targets to `related` (dedupe, keep existing order)
    const final = out.replace(/^related: (\[.*\])\s*$/m, (line, arr) => {
      let existing;
      try {
        existing = JSON.parse(arr);
      } catch {
        return line;
      }
      const merged = [...existing, ...[...newTargets].filter((t) => !existing.includes(t))];
      return `related: [${merged.map((x) => JSON.stringify(x)).join(", ")}]`;
    });
    await writeFile(f, final);
    filesChanged++;
  }

  console.error(`Crosslinks: ${rewritten} links resolved in ${filesChanged} files.`);
  if (unresolved.size) {
    console.error("Still unresolved aveva: links (bundle not captured):");
    for (const [b, n] of [...unresolved.entries()].sort((a, z) => z[1] - a[1])) console.error(`  ${String(n).padStart(4)}  ${b}`);
  }
  if (filesChanged) await addBacklinks(rootDir);
  return { filesChanged, rewritten, unresolved };
}

// standalone entry
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("crosslinks.mjs")) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: node crosslinks.mjs <corpusRoot>");
    process.exit(1);
  }
  await resolveCrosslinks(root);
}
