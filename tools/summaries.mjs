// summaries.mjs — optional pass that adds a one-sentence `summary` to each page's
// frontmatter, right after `title`, using your own API key. Catalog searches then
// match summaries as well as titles. Everything works without it.
//
// Key and model come from the environment or a .env file (see .env.example):
//   Anthropic          ANTHROPIC_API_KEY, optional SUMMARY_MODEL
//   OpenAI-compatible  SUMMARY_MODEL plus OPENAI_API_KEY and/or OPENAI_BASE_URL
//                      (OpenAI, OpenRouter, Ollama, LM Studio, ...)
// With both set, Anthropic wins unless SUMMARY_PROVIDER=openai.
//
// Only pages without a summary are processed, so a stopped run resumes. Pages that
// gain nothing get none: stubs, release notes, generated indexes, and pages with
// under MIN_PROSE characters of prose.
//
//   summaries [--only <path part>] [--limit N] [--dry-run] [--yes] [--force]
//             [--batch N] [--concurrency N] [--model <id>]

import { readdir, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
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

const SYSTEM = `You write one-sentence retrieval summaries for pages in an AVEVA PI System documentation corpus. For each page below, output a single declarative sentence (max 25 words) stating what the page covers, so a reader can decide whether to open it without reading it.

Rules:
- Present tense. Lead with the subject (a noun phrase), not "This page" or "This topic".
- Describe the scope/content; do not merely restate the title.
- Use ONLY information present in the provided text; never infer features not stated.
- Do not mention the product or version (that lives elsewhere in the metadata).
- Plain prose, no markdown.
- For a page that mainly links to sub-topics, summarize the section's scope and name its main sub-topics.

Output EXACTLY one line per page, in the form:
<number>. <summary>
Output nothing else.`;

function buildPrompt(items) {
  return (
    "Pages:\n\n" +
    items.map((it) => `--- Page ${it.n} ---\nTitle: ${it.title}\nBody: ${it.prose}`).join("\n\n") +
    "\n"
  );
}

// ---- providers -----------------------------------------------------------
function pickProvider(modelArg) {
  const env = process.env;
  const openai = Boolean(env.OPENAI_API_KEY || env.OPENAI_BASE_URL);
  const anthropic = Boolean(env.ANTHROPIC_API_KEY);
  const want = env.SUMMARY_PROVIDER || (anthropic ? "anthropic" : openai ? "openai" : "");
  const model = modelArg ?? (env.SUMMARY_MODEL || (want === "anthropic" ? ANTHROPIC_MODEL : ""));
  if (want === "anthropic" && anthropic) return { name: "Anthropic", model, call: callAnthropic };
  if (want === "openai" && openai) {
    if (!model) throw new Error("Set SUMMARY_MODEL to the model your OpenAI-compatible service should use.");
    return { name: env.OPENAI_BASE_URL || "OpenAI", model, call: callOpenAI };
  }
  throw new Error("No API key found. Set ANTHROPIC_API_KEY, or OPENAI_API_KEY / OPENAI_BASE_URL with SUMMARY_MODEL,\nin your environment or in a .env file (copy .env.example).");
}

// POST with retries on network errors, rate limits and server errors.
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
    if (res && ((res.status !== 429 && res.status < 500) || attempt >= 5))
      throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

// Current Claude models think by default, and thinking counts toward max_tokens:
// low effort, plenty of room, and read text blocks by type.
async function callAnthropic(content, model) {
  const body = { model, max_tokens: 8000, system: SYSTEM, messages: [{ role: "user", content }] };
  if (!/haiku-4-5|sonnet-4-5/.test(model)) body.output_config = { effort: "low" };
  const base = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  const j = await post(`${base}/v1/messages`, { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" }, body);
  if (j.stop_reason === "refusal") throw new Error("the model declined this batch");
  return (j.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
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

// parse "<n>. <summary>" lines into Map(n -> summary)
function parseResponse(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\.\s+(.*\S)\s*$/);
    if (m) out.set(Number(m[1]), m[2].trim());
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
  const concurrency = Number(val("--concurrency", CONCURRENCY));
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
    eligible.push({ file, title, prose: cleanProse(parts.body).slice(0, MAX_INPUT) });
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
  const inTok = eligible.reduce((n, it) => n + it.prose.length + it.title.length, 0) / 3.2 + (eligible.length / batchSize) * 400;
  console.log(
    `${eligible.length} pages to ${provider.name} (${provider.model}): very roughly ${(inTok / 1e6).toFixed(2)}M input ` +
      `and ${((eligible.length * 45) / 1e6).toFixed(2)}M output tokens, billed to your key. Page text leaves this computer.`,
  );
  if (!flag("--yes")) {
    if (!process.stdin.isTTY) {
      console.log("Run again with --yes to go ahead.");
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("Go ahead? [y/N] ");
    rl.close();
    if (!/^y/i.test(answer)) return;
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
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
  console.error(
    `${aborted ? "Aborted" : "Done"}: ${written} summaries written; ${eligible.length - written} left for a re-run.`,
  );
}

// standalone entry only; realpath because the path may go through a symlink
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch {} // no .env file
  await main();
}
