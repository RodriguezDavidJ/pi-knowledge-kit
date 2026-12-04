#!/usr/bin/env node
// Corpus verifier. Run after any capture/re-capture batch:
//   node verify.mjs <corpusRoot>
//
// Checks (exit 1 on any FAIL):
//   links   — every [[slug]] resolves within the file's own bundle; every
//             [[alias/slug]] resolves in the bundle with that alias. Fenced code
//             blocks and inline code are ignored. Bare [[slug]] links in files
//             OUTSIDE any bundle (curated indexes) are errors — curated files
//             must use the alias-qualified form.
//   slugs   — unique within each bundle (re-check of capture's guarantee).
//   tables  — GFM shape: delimiter row present, header/delimiter/body column
//             counts match, blank line before the table.
//   fm      — frontmatter parses, has title + valid capture_status.
// Reported but not failing: aveva: leftovers (uncaptured targets), pending stubs.
//
// Bundle boundaries come from maps/*.json (root + alias), same as backlinks.mjs.

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { summaryExempt } from "./summaries.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));
if (!process.argv[2]) {
  console.error("usage: node verify.mjs <corpusRoot>");
  process.exit(1);
}
const root = resolve(process.argv[2]);

async function walk(dir, files = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, files);
    else if (e.name.endsWith(".md")) files.push(p);
  }
  return files;
}

const bundles = [];
for (const f of await readdir(join(toolsDir, "maps"))) {
  if (!f.endsWith(".json")) continue;
  const m = JSON.parse(await readFile(join(toolsDir, "maps", f), "utf8"));
  bundles.push({ root: m.root.split("/").join(sep), alias: m.alias, bundleId: m.bundleId });
}
// Curated field notes: corpus-root notes/, pseudo-bundle alias "notes" (see
// pi-knowledge/notes/index.md). Links/slugs checked like a bundle; frontmatter
// checked against the note schema instead of capture fields.
bundles.push({ root: "notes", alias: "notes", bundleId: null, notes: true });
const NOTE_EVIDENCE = ["tested", "reported"];
const bundleOf = (rel) => bundles.find((b) => rel === b.root || rel.startsWith(b.root + sep));
const byAlias = new Map(bundles.map((b) => [b.alias, b]));
// manuals this repo captures but that aren't here yet (partial build): not a fault in a note
const planned = new Set(JSON.parse(await readFile(join(toolsDir, "..", "bundles.json"), "utf8")).map((b) => b.alias));

const files = await walk(root);
const rels = files.map((f) => f.slice(root.length + 1));

// slug sets per bundle root ("" = outside)
const slugOf = (rel) => {
  const parts = rel.split(sep);
  const base = parts.at(-1);
  return base === "index.md" ? parts.at(-2) : base.replace(/\.md$/, "");
};
const slugSets = new Map(); // bundle root -> Map(slug -> [rels])
for (const rel of rels) {
  const b = bundleOf(rel);
  if (!b) continue;
  if (!slugSets.has(b.root)) slugSets.set(b.root, new Map());
  const s = slugOf(rel);
  const m = slugSets.get(b.root);
  m.set(s, [...(m.get(s) ?? []), rel]);
}

const fails = [];
const warns = [];
let avevaLeft = 0;
let pending = 0;
let missingSummary = 0;
let links = 0;
let notesCount = 0;

// strip fenced code blocks and inline code before scanning for links/tables.
// Code spans first: the opener must be an UNESCAPED backtick (\` outside code
// is a literal backtick, not a delimiter), but inside a span a backslash is
// literal, so the span closes at the next backtick regardless (`\` is a span
// containing one backslash). Leftover \` (escaped backticks outside any code
// span) are dropped last so they can't pair with anything.
const stripCode = (body) =>
  body.replace(/^```[\s\S]*?^```\s*$/gm, "").replace(/(?<!\\)`[^`\n]*`/g, "").replace(/\\`/g, "");

for (let i = 0; i < files.length; i++) {
  const rel = rels[i];
  const text = await readFile(files[i], "utf8");
  const b = bundleOf(rel);

  // frontmatter
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (b?.notes && !["index.md", "catalog.md"].some((f) => rel === join("notes", f))) {
    const f = fm?.[1] ?? "";
    if (!fm) fails.push(`${rel}: note without frontmatter`);
    else {
      for (const k of ["title", "summary", "verified", "applies_to"])
        if (!new RegExp(`^${k}: "..*"$`, "m").test(f)) fails.push(`${rel}: note missing ${k}`);
      if (!/^kind: "note"$/m.test(f)) fails.push(`${rel}: note needs kind: "note"`);
      const ev = f.match(/^evidence: "(.*)"$/m)?.[1];
      if (!NOTE_EVIDENCE.includes(ev)) fails.push(`${rel}: note evidence must be ${NOTE_EVIDENCE.join("|")}`);
      if (!/^verified: "\d{4}-\d{2}-\d{2}"$/m.test(f)) fails.push(`${rel}: note verified must be YYYY-MM-DD`);
      // related must use alias/slug: a bare slug has no bundle to resolve in
      const rm = f.match(/^related: (\[.*\])$/m);
      let rel2 = [];
      try { rel2 = rm ? JSON.parse(rm[1]) : []; } catch { fails.push(`${rel}: note related is not a JSON array`); }
      if (!rel2.length) warns.push(`${rel}: note links no doc topic`);
      for (const t of rel2) {
        const [alias, slug] = t.split("/");
        const tb = byAlias.get(alias);
        if (slug && !tb && planned.has(alias)) continue;
        if (!slug || !tb) fails.push(`${rel}: related "${t}" — use alias/slug of a captured bundle or notes`);
        else if (!slugSets.get(tb.root)?.has(slug)) fails.push(`${rel}: related "${t}" — no topic "${slug}" in ${alias}`);
      }
    }
    notesCount++;
  } else if (b?.notes) {
    // notes/index.md: curated, no frontmatter required
  } else if (b) {
    if (!fm) {
      fails.push(`${rel}: no frontmatter`);
      continue;
    }
    if (!/^title: /m.test(fm[1])) fails.push(`${rel}: frontmatter missing title`);
    const cs = fm[1].match(/^capture_status: "(.*)"$/m);
    if (!cs || !["captured", "partial", "pending"].includes(cs[1])) fails.push(`${rel}: bad capture_status`);
    else if (cs[1] === "pending") pending++;
    // summary presence (report-only): every captured, non-exempt topic should have
    // one. Exempt classes (stub/release-notes/generated-index/contentless) are
    // whitelisted via summaryExempt so an absent field there is not "missing".
    const title = fm[1].match(/^title: "(.*)"$/m)?.[1] ?? "";
    if (!summaryExempt(title, text.slice(fm[0].length), cs?.[1] ?? "") && !/^summary: /m.test(fm[1]))
      missingSummary++;
  }
  const body = stripCode(fm ? text.slice(fm[0].length) : text);

  avevaLeft += (body.match(/\]\(aveva:/g) ?? []).length;

  // links. Inside table cells the wiki-link separator is GFM-escaped ("[[slug\|text]]"
  // — a bare pipe would split the cell), so accept both separators.
  for (const m of body.matchAll(/\[\[([^\]|\\]+)(?:\\?\|[^\]]*)?\]\]/g)) {
    links++;
    const t = m[1];
    if (t.includes("/")) {
      const [alias, slug] = t.split("/");
      const tb = byAlias.get(alias);
      if (!tb) fails.push(`${rel}: [[${t}]] — no captured bundle with alias "${alias}"`);
      else if (!slugSets.get(tb.root)?.has(slug)) fails.push(`${rel}: [[${t}]] — no topic "${slug}" in ${alias}`);
    } else if (!b) {
      fails.push(`${rel}: bare link [[${t}]] outside a bundle — use alias/slug`);
    } else if (!slugSets.get(b.root)?.has(t)) {
      fails.push(`${rel}: [[${t}]] unresolved in bundle ${b.alias}`);
    }
  }

  // tables. A row starts (after list-continuation indent) AND ends with a pipe —
  // AF path prose like `|Level|Average|Interval` starts with one but doesn't end
  // with one, and must not be mistaken for a table.
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const lines = body.split("\n");
  for (let ln = 0; ln < lines.length; ln++) {
    if (!isRow(lines[ln])) continue;
    const start = ln;
    while (ln < lines.length && isRow(lines[ln])) ln++;
    const tbl = lines.slice(start, ln).map((l) => l.trim());
    const cols = (row) => (row.match(/(?<!\\)\|/g) ?? []).length - 1;
    if (tbl.length < 2 || !/^\|[\s:-]+\|/.test(tbl[1]) || !/-/.test(tbl[1])) {
      fails.push(`${rel}: table at body line ${start + 1} lacks delimiter row`);
      continue;
    }
    if (cols(tbl[0]) !== cols(tbl[1])) fails.push(`${rel}: table at body line ${start + 1} header/delimiter column mismatch`);
    if (start > 0 && lines[start - 1].trim() !== "") fails.push(`${rel}: table at body line ${start + 1} missing blank line before`);
    for (let r = 2; r < tbl.length; r++) {
      if (cols(tbl[r]) !== cols(tbl[0])) {
        fails.push(`${rel}: table at body line ${start + 1}, row ${r + 1}: ${cols(tbl[r])} cols vs header ${cols(tbl[0])}`);
        break; // one report per table is enough
      }
    }
  }
}

// slug uniqueness within bundles
for (const [broot, m] of slugSets) {
  for (const [slug, list] of m) {
    if (list.length > 1) fails.push(`${broot}: slug "${slug}" claimed by ${list.join(" AND ")}`);
  }
}

console.log(`verify: ${files.length} files, ${bundles.length} bundles, ${links} wiki links checked`);
console.log(`  field notes: ${notesCount}; pending stubs: ${pending}; unresolved aveva: links: ${avevaLeft}; pages without a summary (optional): ${missingSummary}`);
if (warns.length) {
  console.log(`WARN (${warns.length}):`);
  for (const w of warns.slice(0, 40)) console.log("  " + w);
  if (warns.length > 40) console.log(`  ...and ${warns.length - 40} more`);
}
if (fails.length) {
  console.log(`FAIL (${fails.length}):`);
  for (const f of fails.slice(0, 60)) console.log("  " + f);
  if (fails.length > 60) console.log(`  ...and ${fails.length - 60} more`);
  process.exit(1);
}
console.log("OK");
