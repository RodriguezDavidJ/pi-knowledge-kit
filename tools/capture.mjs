#!/usr/bin/env node
// Capture tool: AVEVA Zoomin docs API -> structured markdown corpus.
//
// Usage:
//   node capture.mjs <bundleId> [--subtree <navPath>] [--stubs-only] [--out <corpusRoot>]
//                    [--domain <dir>] [--alias <bundleDirName>] [--title <title>]
//                    [--graft-orphans] [--map-out <file>]
//
// Walks the bundle TOC (one call = full hierarchy), derives slug = kebab-case(title),
// builds a page-id -> slug map, then writes the tree under {out}/{domain}: a node
// with children becomes {slug}/index.md, a leaf becomes {slug}.md. Bodies come from
// the topic endpoint; cross-links (carried in the HTML as data-navpath +
// data-bundleid) are rewritten to [[slug|text]] within the bundle, or
// [[alias/slug|text]] into another captured bundle (via its persisted map in
// maps/), or left as an aveva: URI for crosslinks.mjs to resolve once the target
// bundle is captured. Normally run by build.mjs.

import { writeFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import TurndownService from "turndown";
import { tables } from "turndown-plugin-gfm";
import { API, NotFoundError, getJSON, getJSONPatiently, patiently, refused } from "./http.mjs";

// ---- args ---------------------------------------------------------------
const args = process.argv.slice(2);
const bundleId = args[0];
if (!bundleId || bundleId.startsWith("--")) {
  console.error("usage: node capture.mjs <bundleId> [--subtree <navPath>] [--stubs-only] [--out <dir>] [--alias <rootDirName>]");
  process.exit(1);
}
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const subtreeRoot = opt("--subtree");
const stubsOnly = args.includes("--stubs-only");
// Discover same-bundle pages that are LINKED (data-navpath) but absent from the
// TOC, fetch them, and graft each under the page that links it. One level only
// (grafted pages are not themselves re-scanned). Used for pi-web-api-reference:
// controller pages link to per-action pages the TOC never lists.
const graftOrphans = args.includes("--graft-orphans");
const toolsDir = dirname(fileURLToPath(import.meta.url));
// --out is the CORPUS root; --domain is the curated top-layer folder the bundle
// lives under (e.g. pi-server). Files land in {out}/{domain}/{alias}/...
const outDir = opt("--out") ?? join(toolsDir, "..");
const domain = opt("--domain") ?? "";
// Short root dir per bundle (e.g. af-pse) — the bundle's root topic slug is
// verbose noise ("welcome-to-...") that would prefix every path an LLM ever sees.
// The alias is the one documented exception to filename = slug, at bundle roots only.
const rootAlias = opt("--alias");
// --map-out: build.mjs captures into a staging folder and wants the map there.
const mapOut = opt("--map-out");

// ---- helpers ------------------------------------------------------------
const kebab = (title) =>
  title
    .replace(/[™®©]/g, "") // strip trademark marks BEFORE NFKD turns ™ into literal "tm"
    .normalize("NFKD").replace(/[̀-ͯ]/g, "") // strip accents
    .toLowerCase()
    .replace(/[’'"“”().,/:;]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// A page that still fails after retries is stubbed and listed in the map's
// failedPages, so the next setup run retries the manual. Three in a row means
// the site, not the page: wait for it to recover (http.mjs patiently), and if it
// doesn't, exit 2 (unreachable) or 3 (refusing us) and write nothing more.
const failedPages = [];
let failStreak = 0;
const giveUp = (e) => process.exit(refused(e) ? 3 : 2);
async function getPage(url, id) {
  try {
    const page = await getJSON(url);
    failStreak = 0;
    return page;
  } catch (e) {
    if (e instanceof NotFoundError) throw e;
    console.error(`  ! ${e.message}`);
    if (++failStreak >= 3) {
      try {
        const page = await patiently(() => getJSON(url), e);
        failStreak = 0;
        return page;
      } catch (last) {
        if (last instanceof NotFoundError) throw last;
        if (last !== e) console.error(`  ! ${last.message}`);
        giveUp(last);
      }
    }
    if (!failedPages.includes(id)) failedPages.push(id);
    throw e;
  }
}

// source_tags: dedup the facet paths, keep the leaf of each unique branch.
function chipsFromLabels(labels_text) {
  if (!labels_text) return [];
  const leaves = new Set();
  for (const path of labels_text.split(";")) {
    const parts = path.split(">").map((s) => s.trim()).filter(Boolean);
    if (parts.length) leaves.add(parts[parts.length - 1]);
  }
  return [...leaves];
}

// Zoomin marks a topic reused in multiple TOC locations with a `_N` nav_path
// suffix; the bare id is the canonical/primary placement, and inbound cross-links
// always target the bare id. We honor the corpus's own rule — reuse is a link, not
// a copy — so a `_N` node writes no file; its id just resolves to the primary slug.
const canonical = (id) => id.replace(/_\d+(\.html)$/, "$1");
const isSecondary = (id) => /_\d+\.html$/.test(id);
// (Sandcastle bundles end in .htm, where _N is a real overload-page suffix, not
// a reuse placement — the .html anchor above is what keeps them distinct.)

// Some TOCs (pi-web-api-reference) contain organizational folder nodes with no
// page behind them (nav_path null). Give them a synthetic id; the write pass
// synthesizes a child-list index instead of fetching.
let syntheticN = 0;
const isSynthetic = (id) => id.startsWith("synthetic:");

// Resolve a relative href id against the DIRECTORY of a base page id, collapsing
// "." and ".." — Sandcastle in-body links are relative to the linking page, so a
// controller at help/controllers/stream.html linking "stream/actions/get.html"
// really points at help/controllers/stream/actions/get.html.
function resolveRel(baseId, rel) {
  const parts = baseId.includes("/") ? baseId.slice(0, baseId.lastIndexOf("/")).split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}
const pageUrl = (id) => `${API}/api/bundle/${bundleId}/page/${encodeURIComponent(id)}`;

// ---- 1. TOC walk: build node list + id->slug map ------------------------
// Slug assignment: one slug per canonical topic. Distinct topics that kebab to
// the same slug (duplicate titles DO occur) get a deterministic -2/-3... suffix
// in TOC order; reuse placements (_N) share their canonical's slug.
const slugByCanonical = new Map();
const usedSlugs = new Map(); // slug -> canonical id that owns it
function slugFor(e, base) {
  const c = canonical(e.nav_path);
  if (slugByCanonical.has(c)) return slugByCanonical.get(c);
  let s = base;
  for (let i = 2; usedSlugs.has(s) && usedSlugs.get(s) !== c; i++) s = `${base}-${i}`;
  if (s !== base) console.error(`  slug disambiguated: "${base}" -> "${s}" for "${e.title}" (${e.nav_path})`);
  slugByCanonical.set(c, s);
  usedSlugs.set(s, c);
  return s;
}

function walk(entries, ancestors, out, multiRoot) {
  for (const e of entries) {
    if (!e.nav_path) e.nav_path = `synthetic:${++syntheticN}`;
    const kids = e.childEntries ?? [];
    const isFolder = kids.length > 0;
    // single-root bundle: the root topic takes the alias. Multi-root: the alias
    // is a wrapper DIRECTORY (see relPath/synthetic index), roots keep real slugs.
    // Zoomin TOCs contain the occasional EMPTY title (seen in da-smt, folders
    // whose page also 404s); an empty slug would collapse into the parent's path
    // and overwrite its index.md, so give those a real name.
    const base =
      !multiRoot && ancestors.length === 0 && rootAlias ? rootAlias : kebab(e.title) || "untitled";
    const slug = slugFor(e, base);
    const node = {
      id: e.nav_path,
      title: e.title,
      slug,
      isFolder,
      // ancestor folder slugs form the directory path
      dir: ancestors.slice(),
    };
    out.push(node);
    walk(kids, isFolder ? [...ancestors, slug] : ancestors, out, multiRoot);
  }
}

function subtree(entries, id) {
  for (const e of entries) {
    if (e.nav_path === id) return [e];
    const f = subtree(e.childEntries ?? [], id);
    if (f) return f;
  }
  return null;
}

// ---- main ---------------------------------------------------------------
const toc = await getJSONPatiently(`${API}/api/bundle/${bundleId}/toc?language=enus`).catch((e) => {
  console.error(`  ! table of contents: ${e.message}`);
  if (e instanceof NotFoundError) process.exit(1);
  giveUp(e);
});
let roots = toc;
if (subtreeRoot) {
  roots = subtree(toc, subtreeRoot);
  if (!roots) throw new Error(`subtree ${subtreeRoot} not found in TOC`);
}

// Bundles come in two TOC shapes: a single root topic (its slug becomes the
// alias) or several top-level topics. The latter need the alias as a wrapper
// directory so the bundle still occupies exactly one folder, plus a synthesized
// index.md standing in for the root topic the source doesn't have.
const multiRoot = roots.length > 1;
if (multiRoot && !rootAlias) {
  console.error(`bundle has ${roots.length} root topics — --alias is required to name its directory`);
  process.exit(1);
}
if (multiRoot) usedSlugs.set(rootAlias, "\0synthetic-root"); // no topic may claim the alias

const allNodes = [];
walk(roots, [], allNodes, multiRoot);

// id (raw AND canonical) -> slug, so links to either form resolve.
const idToSlug = new Map();
for (const n of allNodes) {
  idToSlug.set(n.id, n.slug);
  idToSlug.set(canonical(n.id), n.slug);
}
// Sandcastle bundles prefix TOC nav_paths with "html/" but in-body
// data-navpath (and page hrefs from other bundles) carry the bare filename.
// Key unambiguous basenames too so those links resolve.
const baseOf = (id) => id.slice(id.lastIndexOf("/") + 1);
{
  const byBase = new Map(); // basename -> slug, or null when ambiguous
  for (const n of allNodes) {
    const b = baseOf(n.id);
    if (b === n.id) continue;
    byBase.set(b, byBase.has(b) && byBase.get(b) !== n.slug ? null : n.slug);
  }
  for (const [b, slug] of byBase) if (slug && !idToSlug.has(b)) idToSlug.set(b, slug);
}

// Files are written only for primary placements.
const nodes = allNodes.filter((n) => !isSecondary(n.id));

// Other bundles' persisted maps (maps/{bundleId}.json), for resolving
// cross-bundle links to [[alias/slug]]. Absent map = bundle not captured yet;
// such links stay as aveva: URIs until crosslinks.mjs runs after its capture.
const mapsDir = join(toolsDir, "maps");
const extMaps = new Map(); // bundleId -> { alias, idToSlug: {canonicalId: slug} }
await mkdir(mapsDir, { recursive: true });
// With --map-out, all cross-bundle links are left to crosslinks.mjs, so the result
// doesn't depend on capture order or on maps that an update is about to replace.
for (const f of mapOut ? [] : await readdir(mapsDir)) {
  if (!f.endsWith(".json") || f === `${bundleId}.json`) continue;
  const m = JSON.parse(await readFile(join(mapsDir, f), "utf8"));
  extMaps.set(m.bundleId, m);
}

// ---- 1b. graft orphan-linked pages (opt-in) -----------------------------
// Scan every primary page for same-bundle data-navpath links whose id is not a
// TOC topic; fetch the target and add it as a child of the linking page. Pages
// are cached on the node (_page) so the write pass below reuses them. The parent
// flips to a folder (its file becomes {slug}/index.md). Grafted pages are NOT
// re-scanned, so discovery is exactly one level deep.
if (graftOrphans && !stubsOnly) {
  const discovered = new Map(); // childSourceId -> { parent, linkId }
  let scanned = 0;
  for (const parent of nodes) {
    if (isSynthetic(parent.id)) continue;
    try {
      parent._page = await getPage(pageUrl(parent.id), parent.id);
    } catch {
      continue; // unfetchable parent; the write pass will stub it
    }
    scanned++;
    for (const m of (parent._page.topic_html || "").matchAll(/<a\b[^>]*data-navpath="([^"]+)"[^>]*>/g)) {
      const linkBundle = m[0].match(/data-bundleid="([^"]*)"/)?.[1];
      if (linkBundle && linkBundle !== bundleId) continue; // another bundle: not ours to graft
      const linkId = m[1];
      if (idToSlug.has(linkId) || idToSlug.has(canonical(linkId))) continue; // already a TOC topic
      const childSrc = resolveRel(parent.id, linkId);
      if (idToSlug.has(childSrc)) continue;
      if (!discovered.has(childSrc)) discovered.set(childSrc, { parent, linkId });
    }
  }
  let grafted = 0;
  for (const [childSrc, { parent, linkId }] of discovered) {
    let page;
    try {
      page = await getPage(pageUrl(childSrc), childSrc);
    } catch {
      continue; // not a real page: leave the link as an aveva: leftover
    }
    parent.isFolder = true; // now has children -> {slug}/index.md
    const base = kebab(`${parent.slug}-${baseOf(linkId).replace(/\.html?$/, "")}`);
    const child = {
      id: childSrc,
      linkId, // the body-relative form controllers link by; keyed into the map too
      title: page.title || baseOf(linkId),
      slug: slugFor({ nav_path: childSrc, title: page.title || linkId }, base),
      isFolder: false,
      dir: [...parent.dir, parent.slug],
      _page: page,
    };
    allNodes.push(child);
    nodes.push(child);
    // resolve links to this page whether they use the source id or the body form
    for (const key of [childSrc, canonical(childSrc), linkId, canonical(linkId)]) idToSlug.set(key, child.slug);
    grafted++;
  }
  console.error(`Graft: scanned ${scanned} pages, grafted ${grafted} orphan-linked pages.`);
}

const reused = allNodes.length - nodes.length;
console.error(
  `TOC: ${allNodes.length} placements, ${nodes.length} topics` +
    `${reused ? ` (${reused} reused via _N, collapsed)` : ""}, ` +
    `${nodes.filter((n) => n.isFolder).length} folders${multiRoot ? `, ${roots.length} roots under wrapper ${rootAlias}/` : ""}.`,
);

// filesystem path for a node, relative to the corpus root (domain and, for
// multi-root bundles, the alias wrapper directory included)
const bundleDirSegs = [...(domain ? [domain] : []), ...(multiRoot ? [rootAlias] : [])];
const relPath = (n) => {
  const base = [...bundleDirSegs, ...n.dir, n.slug];
  return n.isFolder ? join(...base, "index.md") : `${join(...base)}.md`;
};

// ---- turndown, with cross-link rewriting --------------------------------
const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
// The source id of the page currently being converted, so link rules can resolve
// Sandcastle's page-relative hrefs (../../../topics/x.html) against it.
let currentPageId = null;
// A plain (non-data-navpath) href INTO this same bundle — Sandcastle emits these
// for same-page-tree references as relative URLs; cross-bundle links use other
// bundle ids and are left for crosslinks.mjs.
const SAME_BUNDLE_HREF = new RegExp(`^https?://docs(?:-be)?\\.aveva\\.com/bundle/${bundleId}/page/(.+?\\.html?)(?:[?#].*)?$`);
td.use(tables); // GFM tables — source uses real <table> markup
// Sandcastle-generated bundles (af-sdk, pi-powershell) inline <script>/<meta>/
// <title> in topic bodies; their text must not leak into the markdown.
td.remove(["script", "style", "meta", "title"]);
// The plugin doesn't collapse newlines inside cells, but a GFM row must be one
// line. Override its cell rules to squeeze whitespace (custom rules win in turndown).
// Also escape bare pipes IN cell content — AF path syntax (|Level|Average) is loose
// in these docs and an unescaped pipe splits the row into extra columns.
const cleanCell = (content, node) => {
  const index = Array.prototype.indexOf.call(node.parentNode.childNodes, node);
  const clean = content
    .trim()
    .replace(/\s*\n\s*/g, " ")
    .replace(/ {2,}/g, " ")
    .replace(/(?<!\\)\|/g, "\\|");
  // a colspan cell occupies N columns: emit N-1 empty cells so later cells in
  // this row keep their true column positions
  const cs = parseInt(node.getAttribute("colspan") || "1", 10) || 1;
  return (index === 0 ? "| " : " ") + clean + " |" + " |".repeat(cs - 1);
};
td.addRule("tableCell", { filter: "td", replacement: cleanCell });
td.addRule("tableHeaderCell", { filter: "th", replacement: cleanCell });
// The plugin only converts tables whose first row is <th>; AVEVA's parameter
// tables start with <td>, so the plugin keeps them as raw HTML. Override `table`
// to match ALL tables (custom rules win) and normalize the result ourselves:
//   - headerless tables get a synthesized empty header + delimiter (GFM requires
//     one before body rows);
//   - rowspan/colspan (GFM can't express either) are flattened by grid
//     simulation — a cell spanning rows claims its column positions in the rows
//     below, and each claimed position becomes an empty cell there, so
//     continuation-row cells stay in their true columns;
//   - every row is padded to the table's max width, and the delimiter is emitted
//     at that width, so column counts always agree.
const cellsOf = (tr) => Array.prototype.filter.call(tr.childNodes, (n) => n.nodeName === "TD" || n.nodeName === "TH");
td.addRule("table", {
  filter: (node) => node.nodeName === "TABLE",
  replacement: (content, node) => {
    const rows = node.rows ? Array.prototype.slice.call(node.rows) : [];
    if (!rows.length) return "";
    const hasHeader = cellsOf(rows[0]).length > 0 && cellsOf(rows[0]).every((c) => c.nodeName === "TH");

    // markdown row lines as the plugin emitted them (drop its delimiter, if any)
    let lines = content
      .split("\n")
      .filter((l) => /^\|/.test(l) && !/^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(l));

    // grid simulation: claimed[r] = column indices occupied by rowspans from above
    const claims = new Map();
    const fixups = [];
    for (let r = 0; r < rows.length; r++) {
      const claimed = [...(claims.get(r) ?? [])].sort((a, b) => a - b);
      fixups.push(claimed);
      let cur = 0;
      for (const cell of cellsOf(rows[r])) {
        while (claimed.includes(cur)) cur++;
        const cs = parseInt(cell.getAttribute("colspan") || "1", 10) || 1;
        const rs = parseInt(cell.getAttribute("rowspan") || "1", 10) || 1;
        for (let rr = r + 1; rr < r + rs; rr++) {
          if (!claims.has(rr)) claims.set(rr, new Set());
          for (let cc = cur; cc < cur + cs; cc++) claims.get(rr).add(cc);
        }
        cur += cs;
      }
    }
    const splitCells = (l) => l.split(/(?<!\\)\|/).slice(1, -1);
    // insert empty cells at claimed positions (only safe when lines match rows 1:1)
    if (lines.length === rows.length) {
      lines = lines.map((l, r) => {
        if (!fixups[r].length) return l;
        const cells = splitCells(l);
        for (const c of fixups[r]) cells.splice(Math.min(c, cells.length), 0, " ");
        return "|" + cells.join("|") + "|";
      });
    }
    // pad every row to uniform width
    const width = Math.max(...lines.map((l) => splitCells(l).length));
    lines = lines.map((l) => {
      const n = splitCells(l).length;
      return n < width ? l + " |".repeat(width - n) : l;
    });

    const delim = "|" + " --- |".repeat(width);
    const header = hasHeader ? lines.shift() : "|" + " |".repeat(width);
    return "\n\n" + [header, delim, ...lines].join("\n") + "\n\n";
  },
});
// Resolve one docs link (bundleid + page id) to a wiki target, or null.
// Bundle scoping matters: f/l bundle variants SHARE page ids, so a foreign id
// must never be looked up in the local map — it can coincidentally match.
function resolveLink(linkBundle, id) {
  if (!linkBundle || linkBundle === bundleId) {
    const slug = idToSlug.get(id);
    return slug ? { target: slug, slug } : null;
  }
  const ext = extMaps.get(linkBundle);
  const slug = ext?.idToSlug[canonical(id)];
  return slug ? { target: `${ext.alias}/${slug}`, slug } : null;
}

// internal cross-links: rewrite to [[slug|text]] / [[alias/slug|text]]
td.addRule("crosslink", {
  filter: (node) => node.nodeName === "A" && node.getAttribute("data-navpath"),
  replacement: (content, node) => {
    const id = node.getAttribute("data-navpath");
    const linkBundle = node.getAttribute("data-bundleid");
    const text = content.trim() || node.textContent.trim();
    let r = resolveLink(linkBundle, id);
    // Sandcastle body links are relative to the linking page; if the bare id
    // misses, retry it resolved against the current page's own source id.
    if (!r && (!linkBundle || linkBundle === bundleId) && currentPageId)
      r = resolveLink(linkBundle, resolveRel(currentPageId, id));
    if (!r) return `[${text}](aveva:${linkBundle}/${id})`; // target bundle not captured (yet)
    return r.slug === kebab(text) && r.target === r.slug ? `[[${r.target}]]` : `[[${r.target}|${text}]]`;
  },
});
// Same-bundle plain hrefs (Sandcastle relative page URLs, no data-navpath) ->
// wiki links, resolved against the current page's path. Cross-bundle plain hrefs
// don't match SAME_BUNDLE_HREF and pass through to crosslinks.mjs untouched.
td.addRule("sameBundleHref", {
  filter: (node) =>
    node.nodeName === "A" && !node.getAttribute("data-navpath") && SAME_BUNDLE_HREF.test(node.getAttribute("href") || ""),
  replacement: (content, node) => {
    const href = node.getAttribute("href");
    const rel = href.match(SAME_BUNDLE_HREF)[1];
    const text = content.trim() || node.textContent.trim();
    const id = currentPageId ? resolveRel(currentPageId, rel) : rel;
    const slug = idToSlug.get(id) ?? idToSlug.get(canonical(id));
    if (!slug) return `[${text}](${href})`; // target not in this bundle after all: leave the URL
    return slug === kebab(text) ? `[[${slug}]]` : `[[${slug}|${text}]]`;
  },
});
// youtube links that arrive as <a href> (autolinked embeds), not iframes
td.addRule("ytlink", {
  filter: (node) =>
    node.nodeName === "A" && /(?:youtube\.com\/embed\/|youtu\.be\/)/.test(node.getAttribute("href") || ""),
  replacement: (_c, node) => {
    const m = node.getAttribute("href").match(/(?:embed\/|youtu\.be\/)([\w-]+)/);
    return m ? `[Watch video on YouTube](https://www.youtube.com/watch?v=${m[1]})` : "";
  },
});
// Sandcastle syntax sections: a language tab strip (C#|VB|C++|F#) followed by
// one <pre> pane per language. The tab nav is javascript junk in markdown;
// emit each pane as a fenced block labeled with its language instead.
const FENCE_LANG = { "c#": "csharp", vb: "vb", "c++": "cpp", "f#": "fsharp" };
td.addRule("langTabs", {
  filter: (node) => node.nodeName === "DIV" && /\btabs-container\b/.test(node.className || ""),
  replacement: (_c, node) => {
    const labels = Array.prototype.map.call(node.querySelectorAll(".nav-tabs a"), (a) => a.textContent.trim());
    const panes = Array.prototype.slice.call(node.querySelectorAll(".tab-pane"));
    return panes
      .map((p, i) => {
        const lang = FENCE_LANG[(labels[i] || "").toLowerCase()] ?? "";
        const text = (p.textContent || "").replace(/^\n+|\s+$/g, "");
        return text ? `\n\n\`\`\`${lang}\n${text}\n\`\`\`\n\n` : "";
      })
      .join("");
  },
});
// stray tab strips outside a tabs-container: pure chrome, drop
td.addRule("tabNav", {
  filter: (node) => node.nodeName === "NAV" && !!node.querySelector?.(".nav-tabs"),
  replacement: () => "",
});
// Bare <pre> blocks (Sandcastle, DocFX; the DITA/Author-it bundles use
// p.codeblockN or entity-escaped paragraphs instead) -> fenced code from
// textContent, which also drops syntax-highlight spans.
td.addRule("preBlock", {
  filter: (node) => node.nodeName === "PRE",
  replacement: (_c, node) => {
    const cls = (node.firstElementChild?.getAttribute?.("class") ?? "") + " " + (node.getAttribute("class") ?? "");
    const lang = cls.match(/\blang(?:uage)?-([\w#+]+)/)?.[1] ?? "";
    const text = (node.textContent || "").replace(/^\n+|\s+$/g, "");
    return text ? `\n\n\`\`\`${lang}\n${text}\n\`\`\`\n\n` : "";
  },
});
// Generator chrome icons (collapse toggles, member-type glyphs in member
// tables) -> their alt text ("Public method" etc.), or nothing.
td.addRule("iconImg", {
  filter: (node) => node.nodeName === "IMG" && /\/icons\//.test(node.getAttribute("src") || ""),
  replacement: (_c, node) => (node.getAttribute("alt") || "").trim(),
});
// Definition lists (Sandcastle parameter/return/exception sections); turndown
// has no dl rule and would run terms and definitions together.
td.addRule("defTerm", {
  filter: "dt",
  replacement: (content) => (content.trim() ? `\n\n**${content.trim()}**\n` : ""),
});
td.addRule("defDesc", {
  filter: "dd",
  replacement: (content) => (content.trim() ? `${content.trim()}\n` : ""),
});
// Code blocks: AVEVA emits them as <p class="codeblockN"> with <br/> line breaks
// and entity-escaped angle brackets (no <pre> in the DITA bundles) — turndown
// sees a paragraph and produces raw unfenced code. Convert to a fenced block.
td.addRule("codeblockPara", {
  filter: (node) => node.nodeName === "P" && /\bcodeblock\d*\b/.test(node.className || ""),
  replacement: (_c, node) => {
    const text = node.innerHTML
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
    return "\n\n```\n" + text.replace(/^\n+|\s+$/g, "") + "\n```\n\n";
  },
});
// UI emphasis spans -> bold
td.addRule("uiemph", {
  filter: (node) =>
    node.nodeName === "SPAN" &&
    /\b(uicontrol|windowtitle|menucascade|wintitle|notelabel|strong)\b/.test(node.className || ""),
  replacement: (content) => (content.trim() ? `**${content.trim()}**` : ""),
});
// inline code-ish spans -> backticks (textContent: markdown escaping is unwanted inside code)
td.addRule("inlinecode", {
  filter: (node) =>
    node.nodeName === "SPAN" &&
    /\b(commandname|filepath|userinput|systemoutput|parametername|messagephrase)\b/.test(node.className || ""),
  replacement: (_c, node) => {
    const t = node.textContent.trim();
    return t ? `\`${t}\`` : "";
  },
});
// semantic italics
td.addRule("inlineital", {
  filter: (node) =>
    node.nodeName === "SPAN" && /\b(variablename|emphasis|citation)\b/.test(node.className || ""),
  replacement: (content) => (content.trim() ? `*${content.trim()}*` : ""),
});
// drop the leading h1 (title lives in frontmatter)
td.addRule("striptitle", {
  filter: (node) => node.nodeName === "H1",
  replacement: () => "",
});
// youtube iframes -> a normal watch URL (the /embed/ player URL errors out of
// context — YT error 153 — so it's useless to an LLM or reader; watch?v= works).
td.addRule("iframe", {
  filter: "iframe",
  replacement: (_c, node) => {
    const src = node.getAttribute("src") || "";
    const yt = src.match(/(?:youtube\.com\/embed\/|youtu\.be\/)([\w-]+)/);
    if (yt) return `\n[Watch video on YouTube](https://www.youtube.com/watch?v=${yt[1]})\n`;
    return src ? `\n[Video](${src})\n` : "";
  },
});

// collect resolvable link targets found in a body (for `related`) — bare slugs
// for in-bundle links, alias/slug for cross-bundle ones
function relatedFrom(html, pageId) {
  const targets = new Set();
  for (const m of html.matchAll(/<a\b[^>]*data-navpath="([^"]+)"[^>]*>/g)) {
    const linkBundle = m[0].match(/data-bundleid="([^"]*)"/)?.[1];
    let r = resolveLink(linkBundle, m[1]);
    if (!r && (!linkBundle || linkBundle === bundleId) && pageId) r = resolveLink(linkBundle, resolveRel(pageId, m[1]));
    if (r) targets.add(r.target);
  }
  // same-bundle plain relative hrefs, resolved like the sameBundleHref rule
  for (const m of html.matchAll(/<a\b(?![^>]*data-navpath)[^>]*href="([^"]+)"[^>]*>/g)) {
    const hm = m[1].match(SAME_BUNDLE_HREF);
    if (!hm) continue;
    const id = pageId ? resolveRel(pageId, hm[1]) : hm[1];
    const slug = idToSlug.get(id) ?? idToSlug.get(canonical(id));
    if (slug) targets.add(slug);
  }
  return [...targets];
}

const fm = (o) => {
  const line = (k, v) =>
    Array.isArray(v) ? `${k}: [${v.map((x) => JSON.stringify(x)).join(", ")}]` : `${k}: ${JSON.stringify(v)}`;
  return ["---", ...Object.entries(o).map(([k, v]) => line(k, v)), "---", ""].join("\n");
};

// ---- 2. write files -----------------------------------------------------
let captured = 0;
for (const n of nodes) {
  const rel = relPath(n);
  const abs = join(outDir, rel);
  await mkdir(dirname(abs), { recursive: true });

  if (stubsOnly) {
    await writeFile(
      abs,
      fm({ title: n.title || "(untitled)", source_tags: [], related: [], capture_status: "pending" }) + "\n",
    );
    continue;
  }

  // organizational TOC node with no page at source: synthesize a child list
  // (generated like the multi-root wrapper index; overwritten on re-capture)
  if (isSynthetic(n.id)) {
    const kids = nodes.filter(
      (k) => k.dir.length === n.dir.length + 1 && k.dir[k.dir.length - 1] === n.slug && k.dir.slice(0, -1).join("/") === n.dir.join("/"),
    );
    const body = `Sections:\n\n` + kids.map((k) => `- [[${k.slug}|${k.title}]]`).join("\n");
    await writeFile(
      abs,
      fm({ title: n.title || "(untitled)", source_tags: [], related: kids.map((k) => k.slug), capture_status: "captured" }) + body + "\n",
    );
    captured++;
    continue;
  }

  let page = n._page; // reused if the graft pass already fetched it
  if (!page) {
    try {
      page = await getPage(pageUrl(n.id), n.id);
    } catch (err) {
      console.error(`  ! ${n.id} ${n.title}: ${err.message} — writing pending stub`);
      await writeFile(abs, fm({ title: n.title || "(untitled)", source_tags: [], related: [], capture_status: "pending" }) + "\n");
      continue;
    }
  }
  currentPageId = n.id; // link rules resolve page-relative hrefs against this
  const body = td.turndown(page.topic_html || "").replace(/\n{3,}/g, "\n\n").trim();
  await writeFile(
    abs,
    fm({
      title: page.title || n.title || "(untitled)",
      source_tags: chipsFromLabels(page.labels_text),
      related: relatedFrom(page.topic_html || "", n.id),
      capture_status: "captured",
    }) + body + "\n",
  );
  captured++;
  if (captured % 25 === 0) console.error(`  ...${captured} captured`);
}
// Multi-root bundles have no source root topic; synthesize the bundle's index.md
// from the TOC so the alias folder follows the folder-has-index convention.
// Generated, not curated — re-capture overwrites it like any captured file.
if (multiRoot && !stubsOnly) {
  const tops = nodes.filter((n) => n.dir.length === 0);
  const title = opt("--title") ?? rootAlias;
  const body =
    `Top-level sections of this bundle:\n\n` + tops.map((n) => `- [[${n.slug}|${n.title}]]`).join("\n");
  await writeFile(
    join(outDir, ...bundleDirSegs, "index.md"),
    fm({ title, source_tags: [], related: tops.map((n) => n.slug), capture_status: "captured" }) + body + "\n",
  );
}

if (!mapOut) console.error(`Done: wrote ${nodes.length} files (${stubsOnly ? "stubs" : `${captured} captured`}) under ${outDir}`);

// Persist this bundle's id->slug map (canonical ids only) so later captures and
// crosslinks.mjs can resolve links INTO this bundle. Written only after a full,
// non-subtree capture — map presence means "this bundle is fully captured".
if (!stubsOnly && !subtreeRoot) {
  const alias = rootAlias ?? nodes[0].slug;
  const idMap = {};
  for (const n of allNodes) if (!isSynthetic(n.id)) idMap[canonical(n.id)] = n.slug;
  // grafted pages are linked by a body-relative id too (e.g. stream/actions/x.html);
  // key that form so crosslinks.mjs / other bundles resolve either shape.
  for (const n of allNodes) if (n.linkId && !(canonical(n.linkId) in idMap)) idMap[canonical(n.linkId)] = n.slug;
  // basename keys (see idToSlug above) so other bundles' plain-URL/page-id
  // links into a Sandcastle bundle resolve through this map too
  {
    const byBase = new Map();
    for (const n of allNodes) {
      if (isSynthetic(n.id)) continue;
      const b = baseOf(canonical(n.id));
      if (b === canonical(n.id)) continue;
      byBase.set(b, byBase.has(b) && byBase.get(b) !== n.slug ? null : n.slug);
    }
    for (const [b, slug] of byBase) if (slug && !(b in idMap)) idMap[b] = slug;
  }
  await writeFile(
    mapOut ?? join(mapsDir, `${bundleId}.json`),
    JSON.stringify({ bundleId, alias, domain, root: domain ? `${domain}/${alias}` : alias, capturedAt: new Date().toISOString().slice(0, 10), ...(graftOrphans ? { graftOrphans: true } : {}), ...(failedPages.length ? { failedPages } : {}), idToSlug: idMap }, null, 1),
  );
  if (!mapOut) console.error(`Map: maps/${bundleId}.json (alias ${alias}, ${Object.keys(idMap).length} ids)`);
}

// Backlink pass — invert `related` into `inbound` so it never goes stale on
// re-capture. Skipped for stubs (no bodies, no links). Corpus-wide and
// bundle-scoped: cross-bundle `related` entries (alias/slug) become inbound
// entries on topics in other bundles.
if (!stubsOnly && !mapOut) {
  const { addBacklinks } = await import("./backlinks.mjs");
  await addBacklinks(outDir);
}
