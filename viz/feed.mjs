// viz/feed.mjs — turn coding-agent session logs into rich graph events.
//
// Reads Claude Code (~/.claude/projects/**/<session>.jsonl) and Codex
// (~/.codex/sessions/**/*.jsonl) logs locally. Emits structured events:
//
//   { at, type: "prompt", prompt }                          — user question that triggered lookup
//   { at, type: "tool", tool, label, query, quoted, items: [{ id, k }], scan: [domain] }
//   { at, type: "answer", preview }                         — agent finished synthesizing answer
//
// where k is how deeply the agent accessed each page:
//   hit   page appeared in a search result or listing (path only)
//   peek  frontmatter, title/summary catalog line, or head (<= 15 lines) was loaded
//   read  the full page was opened and read
// and scan names a domain whose catalog was read ("*" = corpus README orientation).

import fs from "node:fs";
import os from "node:os";
import path, { posix } from "node:path";

const PEEK_LINES = 15; // frontmatter + title fits in ~10-15 lines
const MAX_ITEMS = 420;
const RANK = { hit: 1, peek: 2, read: 3 };

// ---- path resolution ------------------------------------------------------------

export function createIndex(ids) {
  const known = new Set(ids);
  const tails = new Map();
  for (const id of ids) {
    const parts = id.split("/");
    for (let i = 1; i < parts.length; i++) {
      const tail = parts.slice(i).join("/");
      if (parts.length - i === 1 && /^(index|catalog|readme)\.md$/i.test(tail)) continue;
      tails.set(tail, tails.has(tail) ? null : id);
    }
  }
  const afterMarker = (p) => {
    const i = p.lastIndexOf("pi-knowledge/");
    return i === -1 ? null : p.slice(i + "pi-knowledge/".length);
  };
  return {
    resolve(token, cwd) {
      let p = token.replaceAll("\\", "/").replace(/^\.\//, "");
      if (known.has(p)) return p;
      const a = afterMarker(p);
      if (a !== null) return known.has(a) ? a : null;
      if (cwd) {
        const j = afterMarker(posix.normalize(cwd.replaceAll("\\", "/") + "/" + p));
        if (j !== null && known.has(j)) return j;
      }
      return tails.get(p) ?? null;
    },
  };
}

// ---- shell parsing --------------------------------------------------------------

function commands(line) {
  const out = [];
  let words = [];
  let w = null;
  let q = null;
  const endWord = () => {
    if (w !== null) words.push(w);
    w = null;
  };
  const endCmd = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < line.length) w += line[++i];
      else w += c;
    } else if (c === "'" || c === '"') {
      q = c;
      w ??= "";
    } else if (c === "\\" && i + 1 < line.length && line[i + 1] !== "\n") {
      w = (w ?? "") + line[++i];
    } else if (/\s/.test(c)) {
      if (c === "\n") endCmd();
      else endWord();
    } else if (c === ";" || c === "|" || c === "&") {
      endCmd();
      if (line[i + 1] === c) i++;
    } else if ((c === ">" || c === "<") && w === null) {
      while (line[i + 1] === ">" || line[i + 1] === "&") i++;
      while (/\s/.test(line[i + 1] ?? "")) i++;
      let j = i + 1;
      while (j < line.length && !/[\s;|&]/.test(line[j])) j++;
      i = j - 1;
    } else w = (w ?? "") + c;
  }
  endCmd();
  return out;
}

const READERS = /^(cat|type|gc|get-content|less|more|bat|tail|nl|view)$/i;

function shell(line, cwd) {
  const reads = []; // [path, kind, cwd]
  const queries = [];
  for (const words of commands(line)) {
    const cmd = words[0].replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
    const rest = words.slice(1);
    if (cmd === "cd" || cmd === "pushd" || cmd === "set-location") {
      const to = rest.find((x) => !x.startsWith("-"));
      if (to) cwd = /^([a-z]:|\/|~)/i.test(to) || !cwd ? to : posix.join(cwd.replaceAll("\\", "/"), to);
      continue;
    }
    const files = rest.filter((x) => /\.md$/i.test(x));
    if (READERS.test(cmd)) {
      let n = Infinity;
      const k = rest.findIndex((x) => /^-(totalcount|head|first)$/i.test(x));
      if (k !== -1) n = +rest[k + 1];
      for (const f of files) reads.push([f, n <= PEEK_LINES ? "peek" : "read", cwd]);
    } else if (cmd === "head") {
      let n = 10;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "-n") n = +rest[i + 1];
        else if (/^-\d+$/.test(rest[i])) n = -rest[i];
        else if (/^-n\d+$/.test(rest[i])) n = +rest[i].slice(2);
        else if (rest[i] === "-c") n = +rest[i + 1] <= 900 ? 1 : Infinity;
      }
      for (const f of files) reads.push([f, n <= PEEK_LINES ? "peek" : "read", cwd]);
    } else if (cmd === "sed") {
      const range = rest.map((x) => x.match(/^(\d+)(?:,(\d+))?p$/)).find(Boolean);
      const end = range ? +(range[2] ?? range[1]) : Infinity;
      for (const f of files) reads.push([f, end <= PEEK_LINES ? "peek" : "read", cwd]);
    } else if (/^(grep|egrep|rg|ag|ack|findstr|select-string|sls|git)$/.test(cmd)) {
      const args = cmd === "git" ? rest.slice(1) : rest;
      let pat = null;
      for (let i = 0; i < args.length; i++) {
        if (/^(-e|--regexp|-pattern)$/i.test(args[i])) pat = args[++i];
        else if (/^-(m|A|B|C|-max-count|-glob|g|-include|-exclude|path)$/i.test(args[i])) i++;
        else if (!args[i].startsWith("-") && pat === null) pat = args[i];
      }
      if (pat) queries.push(pat);
    }
  }
  return { reads, queries, cwd };
}

// ---- output & prompt parsing ----------------------------------------------------

const PATHS = /[\w.\-]+(?:[\\/][\w.\-]+)*\.md\b/g;

function scanOutput(text, cwd, index, add) {
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line.includes(".md")) continue;
    for (const m of line.matchAll(PATHS)) {
      const id = index.resolve(m[0], cwd);
      if (!id) continue;
      const after = line.slice(m.index + m[0].length);
      // catalog lines ("path | title | summary") and frontmatter grep hits show triage metadata
      const k = /^\s*\|/.test(after) || /^[:\-]\d*[:\-]?\s*(title|summary|related):/.test(after) ? "peek" : "hit";
      add(id, k);
      if (++n > MAX_ITEMS * 4) return;
    }
  }
}

const textOf = (c) =>
  typeof c === "string"
    ? c
    : Array.isArray(c)
      ? c
          .map((b) =>
            typeof b === "string"
              ? b
              : b?.type === "text" || b?.type === "input_text" || b?.type === "output_text"
                ? b.text
                : "",
          )
          .join("\n")
      : c && typeof c === "object" && typeof c.output === "string"
        ? c.output
        : "";

function cleanPrompt(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<local-command-[a-z-]+>[\s\S]*?<\/local-command-[a-z-]+>/gi, "")
    .replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/gi, "")
    .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .replace(/<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/gi, "")
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, "")
    .replace(/^#\s*AGENTS\.md instructions[\s\S]*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.length < 4) return "";
  if (/^(clear|exit|quit|compact|help)$/i.test(s)) return "";
  if (s.length > 180) s = s.slice(0, 177).trimEnd() + "…";
  return s;
}

function extractUserText(content) {
  if (typeof content === "string") return cleanPrompt(content);
  if (Array.isArray(content)) {
    const hasToolResult = content.some((b) => b?.type === "tool_result");
    const texts = content
      .filter((b) => typeof b === "string" || b?.type === "text" || b?.type === "input_text")
      .map((b) => (typeof b === "string" ? b : b.text));
    if (hasToolResult && !texts.length) return "";
    return cleanPrompt(texts.join(" "));
  }
  return "";
}

// ---- the feed -------------------------------------------------------------------

export function createFeed(index, domains, emit) {
  const calls = new Map();
  let cwd = null;
  let pendingPrompt = null; // { at, text } — emitted only once this turn actually touches the corpus
  let turnTouched = false;
  let turnAnswered = false;

  const domainOf = (p) => {
    if (/(^|[\\/])pi-knowledge[\\/]README\.md$/i.test(p) || (/^README\.md$/i.test(p) && /pi-knowledge$/.test(String(cwd)))) return "*";
    const m = p.replaceAll("\\", "/").match(/pi-knowledge\/([^/]+)\/catalog\.md$/) ?? p.match(/^([^/\\]+)[\\/]catalog\.md$/);
    return m && domains.includes(m[1]) ? m[1] : null;
  };

  function flushPrompt(fallbackAt) {
    if (pendingPrompt) {
      emit({ at: Math.min(pendingPrompt.at, fallbackAt - 50), type: "prompt", prompt: pendingPrompt.text, items: [], scan: [] });
      pendingPrompt = null;
    }
    turnTouched = true;
    turnAnswered = false;
  }

  function finish(call, output) {
    const { name, input, at } = call;
    const raw = JSON.stringify(input ?? "");
    const related = /pi-knowledge/.test(raw) || /pi-knowledge/.test(call.cwd ?? "") || /pi-knowledge/.test(output.slice(0, 20000));
    if (!related) return;
    const items = new Map();
    const scan = new Set();
    const add = (id, k) => {
      if (!items.has(id) || RANK[k] > RANK[items.get(id)]) items.set(id, k);
    };
    let label = null;
    let query = null;
    let quoted = true;
    let skipOutput = false;
    const tool = String(name || "").toLowerCase();

    if (tool === "skill") {
      if (/pi-knowledge/i.test(String(input.skill ?? input.name ?? ""))) {
        scan.add("*");
        label = "Activated pi-knowledge skill";
        quoted = false;
      }
      skipOutput = true;
    } else if (tool === "read" || tool === "view" || tool === "read_file" || tool === "view_file") {
      const f = input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? "";
      const d = domainOf(f);
      if (d) scan.add(d);
      else {
        const id = index.resolve(f, call.cwd);
        if (id) {
          const lim = input.limit ?? (input.EndLine ? input.EndLine - (input.StartLine ?? 1) + 1 : null);
          const off = input.offset ?? input.StartLine ?? 1;
          add(id, lim && off <= 3 && lim <= PEEK_LINES ? "peek" : "read");
        }
      }
      skipOutput = true;
    } else if (tool === "grep" || tool === "glob" || tool === "search" || tool === "grep_search" || tool === "find_by_name") {
      query = input.pattern ?? input.query ?? input.Query ?? input.Pattern ?? null;
      label = query;
      const targetPath = String(input.path ?? input.SearchPath ?? call.cwd ?? "").replaceAll("\\", "/");
      const dm = targetPath.match(/pi-knowledge\/([^/]+)/);
      if (dm && domains.includes(dm[1])) scan.add(dm[1]);
      else if (/pi-knowledge/.test(targetPath)) scan.add("*");
    } else {
      const line = input.command ?? input.cmd ?? input.script ?? input.CommandLine ?? "";
      let cmdline;
      if (Array.isArray(line)) {
        const bin = String(line[0] ?? "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
        if (/^(sh|bash|zsh|dash|cmd|powershell|pwsh)$/.test(bin) && line.length >= 2) {
          cmdline = String(line[line.length - 1]);
        } else {
          cmdline = line.map((a) => (/[\s"'|&;<>]/.test(String(a)) ? JSON.stringify(String(a)) : String(a))).join(" ");
        }
      } else {
        cmdline = String(line);
      }
      const sh = shell(cmdline, input.workdir ?? input.cwd ?? call.cwd);
      for (const [f, k, atCwd] of sh.reads) {
        const d = domainOf(f) ?? domainOf(posix.join((atCwd ?? "").replaceAll("\\", "/"), f));
        if (d) scan.add(d);
        else {
          const id = index.resolve(f, atCwd);
          if (id) add(id, k);
        }
      }
      if (sh.queries.length) query = sh.queries.join(" · ");
      label = input.description || query || null;
      quoted = !input.description;
      call.cwd = sh.cwd;
      if (sh.queries.length) {
        const dm =
          String(sh.cwd ?? "").replaceAll("\\", "/").match(/pi-knowledge\/([^/]+)/) ??
          cmdline.replaceAll("\\", "/").match(/pi-knowledge\/([^/\s"'`]+)/);
        if (dm && domains.includes(dm[1])) scan.add(dm[1]);
      }
      if (scan.size && !sh.queries.length) skipOutput = true;
    }
    if (!skipOutput && output) scanOutput(output, call.cwd, index, add);
    if (items.size && scan.has("*") && tool !== "skill") scan.delete("*");
    if (!items.size && !scan.size) return;

    flushPrompt(at);
    let list = [...items].map(([id, k]) => ({ id, k }));
    if (list.length > MAX_ITEMS) {
      list = list.filter((x) => x.k !== "hit").concat(list.filter((x) => x.k === "hit")).slice(0, MAX_ITEMS);
    }
    emit({ at, type: "tool", tool: name, label, query, quoted, items: list, scan: [...scan] });
  }

  function start(id, name, input, at) {
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = { command: input };
      }
    }
    calls.set(id, { name, input: input ?? {}, cwd, at });
  }

  function end(id, output, at) {
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    call.at = at ?? call.at;
    finish(call, textOf(output));
  }

  return {
    line(o) {
      const at = Date.parse(o.timestamp ?? o.payload?.timestamp ?? "") || Date.now();
      if (o.cwd) cwd = o.cwd;

      // Claude Code user prompt
      if (o.type === "user" && !o.isMeta && !o.isCompactSummary && o.message?.role === "user") {
        const txt = extractUserText(o.message.content);
        if (txt) {
          pendingPrompt = { at, text: txt };
          turnTouched = false;
          turnAnswered = false;
        }
      }

      // Claude Code messages (tool_use, tool_result, assistant synthesis)
      const content = o.message?.content;
      if (Array.isArray(content)) {
        let sawToolUse = false;
        let assistantText = "";
        for (const b of content) {
          if (b?.type === "tool_use") {
            sawToolUse = true;
            start(b.id, b.name, b.input, at);
          } else if (b?.type === "tool_result") {
            end(b.tool_use_id, b.content, at);
          } else if (o.type === "assistant" && b?.type === "text" && b.text) {
            assistantText += b.text;
          }
        }
        if (o.type === "assistant" && !sawToolUse && turnTouched && !turnAnswered && assistantText.trim().length > 40) {
          turnAnswered = true;
          const preview = assistantText.replace(/[#*`>\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
          emit({ at, type: "answer", preview, items: [], scan: [] });
        }
        return;
      }

      // Codex logs
      if (o.type === "turn_context" || o.type === "session_meta") {
        if (o.payload?.cwd) cwd = o.payload.cwd;
        return;
      }
      if (o.type === "event_msg" && o.payload?.type === "user_message") {
        const txt = cleanPrompt(o.payload.message);
        if (txt) {
          pendingPrompt = { at, text: txt };
          turnTouched = false;
          turnAnswered = false;
        }
        return;
      }
      if (o.type === "event_msg" && o.payload?.type === "agent_message") {
        const txt = String(o.payload.message ?? "").trim();
        if (turnTouched && !turnAnswered && txt.length > 40) {
          turnAnswered = true;
          const preview = txt.replace(/[#*`>\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
          emit({ at, type: "answer", preview, items: [], scan: [] });
        }
        return;
      }
      const p = o.type === "response_item" ? o.payload : o;
      if (!p || typeof p !== "object") return;
      if (p.type === "message" && p.role === "user") {
        const txt = extractUserText(p.content);
        if (txt) {
          pendingPrompt = { at, text: txt };
          turnTouched = false;
          turnAnswered = false;
        }
      } else if (p.type === "message" && p.role === "assistant") {
        const txt = textOf(p.content).trim();
        if (turnTouched && !turnAnswered && txt.length > 40) {
          turnAnswered = true;
          const preview = txt.replace(/[#*`>\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
          emit({ at, type: "answer", preview, items: [], scan: [] });
        }
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        start(p.call_id ?? p.id, p.name, p.arguments ?? p.input, at);
      } else if (p.type === "local_shell_call") {
        start(p.call_id ?? p.id, "shell", { command: p.action?.command, workdir: p.action?.working_directory }, at);
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output" || p.type === "local_shell_call_output") {
        let out = p.output;
        if (typeof out === "string" && out.startsWith("{")) {
          try {
            out = JSON.parse(out).output ?? out;
          } catch {}
        }
        end(p.call_id ?? p.id, out, at);
      }
    },
  };
}

// ---- session log discovery & parsing -------------------------------------------

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CLAUDE_ROOT = path.join(os.homedir(), ".claude", "projects");
const CODEX_ROOT = path.join(CODEX_HOME, "sessions");
export const LOG_ROOTS = [CLAUDE_ROOT, CODEX_ROOT];
export const agentOf = (file) => (path.resolve(file).startsWith(path.resolve(CODEX_ROOT)) ? "Codex" : "Claude Code");

export function logFiles() {
  const out = [];
  for (const root of LOG_ROOTS) {
    if (!fs.existsSync(root)) continue;
    for (const rel of fs.readdirSync(root, { recursive: true })) {
      if (!String(rel).endsWith(".jsonl")) continue;
      const f = path.join(root, String(rel));
      try {
        out.push({ f, mtime: fs.statSync(f).mtimeMs });
      } catch {}
    }
  }
  return out;
}

export function parseLines(text) {
  const out = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {}
  }
  return out;
}

export function sessionEvents(file, index, domains) {
  const files = [file];
  const sub = path.join(file.replace(/\.jsonl$/, ""), "subagents");
  if (fs.existsSync(sub)) {
    for (const s of fs.readdirSync(sub)) if (s.endsWith(".jsonl")) files.push(path.join(sub, s));
  }
  const events = [];
  for (const f of files) {
    const feed = createFeed(index, domains, (e) => events.push(e));
    for (const o of parseLines(fs.readFileSync(f, "utf8"))) feed.line(o);
  }
  return events.sort((a, b) => a.at - b.at);
}

export function findSessions(index, domains, limit = 12) {
  const files = logFiles()
    .filter(({ f, mtime }) => !/[\\/]subagents[\\/]/.test(f) && Date.now() - mtime > 15000)
    .sort((a, b) => b.mtime - a.mtime);
  const found = [];
  for (const { f, mtime } of files.slice(0, 300)) {
    let raw;
    try {
      raw = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (!raw.includes("pi-knowledge")) continue;
    const events = sessionEvents(f, index, domains);
    const reads = events.reduce((n, e) => n + (e.items?.filter((x) => x.k === "read").length || 0), 0);
    const peeks = events.reduce((n, e) => n + (e.items?.filter((x) => x.k === "peek").length || 0), 0);
    if (!reads && !peeks) continue;
    const prompt = events.find((e) => e.type === "prompt")?.prompt ?? "";
    found.push({ file: f, mtime, eventsCount: events.length, reads, peeks, prompt });
    if (found.length >= limit) break;
  }
  return found;
}

export function watchLogs(onLine) {
  const started = Date.now();
  const tracked = new Map();
  for (const { f, mtime } of logFiles()) {
    try {
      tracked.set(f, { offset: fs.statSync(f).size, rest: "", mtime });
    } catch {}
  }
  const readFileDelta = (f, t) => {
    let size;
    try {
      size = fs.statSync(f).size;
    } catch {
      tracked.delete(f);
      return;
    }
    if (size < t.offset) t.offset = 0;
    if (size === t.offset) return;
    try {
      const fd = fs.openSync(f, "r");
      const buf = Buffer.alloc(size - t.offset);
      fs.readSync(fd, buf, 0, buf.length, t.offset);
      fs.closeSync(fd);
      t.offset = size;
      const text = t.rest + buf.toString("utf8");
      const cut = text.lastIndexOf("\n");
      if (cut === -1) {
        t.rest = text;
        return;
      }
      t.rest = text.slice(cut + 1);
      for (const o of parseLines(text.slice(0, cut + 1))) onLine(f, o);
    } catch {}
  };
  const poll = () => {
    for (const [f, t] of tracked) readFileDelta(f, t);
  };
  const discover = () => {
    for (const { f, mtime } of logFiles()) {
      if (!tracked.has(f) && mtime >= started - 5000) {
        const t = { offset: 0, rest: "", mtime };
        tracked.set(f, t);
        readFileDelta(f, t);
      }
    }
  };
  setInterval(poll, 180);
  setInterval(discover, 600);
}
