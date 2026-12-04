// catalog.mjs — generate {domain}/catalog.md: one line per topic
// (`path | title | summary`, or `path | title` for a page without a summary), so
// one search scans every topic in a domain without body noise. Overwritten on
// every run; never hand-edit. No frontmatter, so the other tools skip it.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { splitFrontmatter } from "./summaries.mjs";

const titleOf = (fm) => fm.match(/^title: "(.*)"$/m)?.[1] ?? "";
const summaryOf = (fm) => fm.match(/^summary: "(.*)"$/m)?.[1] ?? "";
const statusOf = (fm) => fm.match(/^capture_status: "(.*)"$/m)?.[1] ?? "";

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.name.endsWith(".md")) yield p;
  }
}

export async function writeCatalogs(corpusRoot) {
  const domains = [];
  for (const entry of await readdir(corpusRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) domains.push(entry.name);
  }

  for (const domain of domains) {
    const domainDir = join(corpusRoot, domain);
    const lines = [];
    let skippedPending = 0;

    for await (const file of walk(domainDir)) {
      const rel = relative(domainDir, file).split(sep).join("/");
      if (rel === "index.md" || rel === "catalog.md") continue; // curated / self
      const parsed = splitFrontmatter(await readFile(file, "utf8"));
      if (!parsed) continue; // curated file (no frontmatter)
      if (statusOf(parsed.fm) === "pending") {
        skippedPending++;
        continue; // stub — body isn't real yet
      }
      const title = titleOf(parsed.fm);
      const summary = summaryOf(parsed.fm);
      lines.push(summary ? `${rel} | ${title} | ${summary}` : `${rel} | ${title}`);
    }

    lines.sort();
    const header = [
      `# Catalog: ${domain} (generated — do not edit)`,
      "",
      "One line per topic: `path | title | summary`, or `path | title` for a page",
      "without a summary. Paths are relative to this folder.",
      "",
    ];
    await writeFile(join(domainDir, "catalog.md"), header.concat(lines, "").join("\n"));
    console.log(
      `${domain}/catalog.md: ${lines.length} topics` +
        (skippedPending ? ` (${skippedPending} pending skipped)` : "")
    );
  }
}
