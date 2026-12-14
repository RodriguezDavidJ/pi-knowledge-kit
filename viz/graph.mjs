// viz/graph.mjs — 3D PI System Knowledge Graph visualizer & live agent telemetry server.
//
//   node viz/graph.mjs                 build standalone HTML (viz/graph.html)
//   node viz/graph.mjs live            serve & light up live as coding agents search and read
//   node viz/graph.mjs replay [file]   replay a past session with timeline scrubber & export
//   node viz/graph.mjs sessions        list recent sessions that touched the corpus
//
// Also runs via `setup.ps1 graph [live|replay|sessions]` / `sh setup.sh graph ...`.
// Options: --port 4646, --no-open, --corpus <folder>, --out <file>, --speed <n>, --loop.
//
// viz/graph.html holds page titles & summaries from captured docs, so it stays local
// (.gitignore keeps it out of git). Live mode only reads local session logs on 127.0.0.1.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentOf, createFeed, createIndex, findSessions, sessionEvents, watchLogs } from "./feed.mjs";

const vizDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(vizDir, "..");
const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("--") ? args.shift() : "build";
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const flag = (n) => args.includes(n);

function hasCapturedPages(dir) {
  if (!dir || !fs.existsSync(path.join(dir, "README.md"))) return false;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const sub = path.join(dir, e.name);
      if (fs.existsSync(path.join(sub, "catalog.md"))) return true;
      for (const s of fs.readdirSync(sub, { withFileTypes: true })) {
        if (s.isDirectory()) return true;
      }
    }
  } catch {}
  return false;
}

function discoverCorpus() {
  const local = path.join(repo, "pi-knowledge");
  if (hasCapturedPages(local)) return local;
  const envDir = process.env.PI_KNOWLEDGE_CORPUS;
  if (envDir && hasCapturedPages(envDir)) return path.resolve(envDir);
  const home = os.homedir();
  for (const sk of [
    path.join(home, ".claude", "skills", "pi-knowledge", "SKILL.md"),
    path.join(home, ".agents", "skills", "pi-knowledge", "SKILL.md"),
    path.join(home, ".codex", "skills", "pi-knowledge", "SKILL.md"),
  ]) {
    try {
      const m = fs.readFileSync(sk, "utf8").match(/^Corpus root:\s*`([^`]+)`/m);
      if (m && hasCapturedPages(m[1])) {
        console.log(`Using corpus from installed skill: ${m[1]}`);
        return m[1];
      }
    } catch {}
  }
  return local;
}

const corpusOpt = opt("--corpus", null);
const corpus = corpusOpt ? path.resolve(process.cwd(), corpusOpt) : discoverCorpus();
const outOpt = opt("--out", null);
const outFile = outOpt ? path.resolve(process.cwd(), outOpt) : path.join(vizDir, "graph.html");
const DOMAIN_ORDER = ["pi-server", "visualization", "data-ingress", "developer", "connect", "notes"];

// ---- corpus reading -------------------------------------------------------------

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

function frontmatter(text) {
  text = text.replaceAll("\r\n", "\n");
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end === -1) return null;
  const fm = {};
  for (const line of text.slice(4, end).split("\n")) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!m) continue;
    try {
      fm[m[1]] = JSON.parse(m[2]);
    } catch {
      fm[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
    }
  }
  return fm;
}

async function headAsync(file) {
  const fh = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, bytesRead);
    return bytesRead < buf.length || /\n---\r?\n/.test(text.slice(3)) ? text : await fs.promises.readFile(file, "utf8");
  } finally {
    await fh.close();
  }
}

const heading = (text) => text.match(/^#\s+(.+)$/m)?.[1].trim();
const titleCase = (s) => s.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

async function readCorpus() {
  if (!fs.existsSync(path.join(corpus, "README.md"))) throw new Error(`No corpus at ${corpus}. Run setup first or pass --corpus <dir>.`);
  const nodes = new Map();
  const slugs = new Map();
  const cacheFile = path.join(vizDir, ".cache", "graph-cache.json");
  let cache = {};
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (c.corpus === corpus) cache = c.files;
  } catch {}
  const fresh = {};

  const files = walk(corpus);
  const candidates = [];
  for (const file of files) {
    const rel = path.relative(corpus, file).split(path.sep);
    if (rel.length < 2 || rel[rel.length - 1] === "catalog.md") continue;
    candidates.push({ file, rel, id: rel.join("/") });
  }

  const misses = [];
  for (const item of candidates) {
    const mtime = fs.statSync(item.file).mtimeMs;
    item.mtime = mtime;
    item.text = cache[item.id]?.[0] === mtime ? cache[item.id][1] : null;
    if (item.text === null) misses.push(item);
  }

  if (misses.length > 0) {
    const total = misses.length;
    const showProgress = total > 200;
    let done = 0;
    let next = 0;
    const workers = Math.min(64, total);
    if (showProgress) process.stdout.write(`Indexing ${total.toLocaleString()} pages (first run, cached after)... 0%`);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < total) {
          const item = misses[next++];
          const full = await headAsync(item.file);
          const h = heading(full);
          item.text = (full.match(/^---\r?\n[\s\S]*?\n---/)?.[0] ?? "") + (h ? `\n# ${h}\n` : "");
          done++;
          if (showProgress && (done % 400 === 0 || done === total)) {
            process.stdout.write(`\rIndexing ${total.toLocaleString()} pages (first run, cached after)... ${Math.round((done / total) * 100)}%`);
          }
        }
      }),
    );
    if (showProgress) process.stdout.write("\r" + " ".repeat(72) + "\r");
  }

  for (const { rel, id, mtime, text } of candidates) {
    const domain = rel[0];
    fresh[id] = [mtime, text];
    const isIndex = rel[rel.length - 1] === "index.md";
    if (rel.length === 2 && isIndex) {
      nodes.set(id, { id, kind: 0, domain, alias: null, title: heading(text) ?? titleCase(domain), summary: "", related: [] });
      continue;
    }
    const fm = frontmatter(text);
    if (!fm) continue;
    const alias = domain === "notes" ? "notes" : rel[1];
    const slug = isIndex ? rel[rel.length - 2] : rel[rel.length - 1].replace(/\.md$/, "");
    const kind = domain === "notes" ? 3 : rel.length === 3 && isIndex ? 1 : 2;
    nodes.set(id, { id, kind, domain, alias, title: fm.title || titleCase(slug), summary: fm.summary || "", related: fm.related || [] });
    if (!slugs.has(`${alias}/${slug}`)) slugs.set(`${alias}/${slug}`, id);
  }
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ corpus, files: fresh }));
  } catch {}

  for (const d of new Set([...nodes.values()].map((n) => n.domain))) {
    const id = `${d}/index.md`;
    if (!nodes.has(id)) nodes.set(id, { id, kind: 0, domain: d, alias: null, title: titleCase(d), summary: "", related: [] });
  }

  const parentOf = (id) => {
    const parts = id.split("/");
    let dir = parts.slice(0, parts[parts.length - 1] === "index.md" ? -2 : -1);
    while (dir.length) {
      const p = [...dir, "index.md"].join("/");
      if (nodes.has(p) && p !== id) return p;
      dir = dir.slice(0, -1);
    }
    return null;
  };

  const list = [...nodes.values()].sort(
    (a, b) => DOMAIN_ORDER.indexOf(a.domain) - DOMAIN_ORDER.indexOf(b.domain) || a.kind - b.kind || a.id.localeCompare(b.id),
  );
  const idx = new Map(list.map((n, i) => [n.id, i]));
  const parent = list.map((n) => (n.kind === 0 ? -1 : (idx.get(parentOf(n.id)) ?? -1)));
  const seen = new Set();
  const links = [];
  for (const n of list) {
    for (const r of n.related) {
      const key = String(r).split("|")[0].trim();
      const t = slugs.get(key.includes("/") ? key : `${n.alias}/${key}`);
      if (!t || t === n.id) continue;
      const a = idx.get(n.id);
      const b = idx.get(t);
      const k = a < b ? `${a} ${b}` : `${b} ${a}`;
      if (seen.has(k) || parent[a] === b || parent[b] === a) continue;
      seen.add(k);
      links.push(a, b);
    }
  }
  return { list, parent, links };
}

// ---- 3D organic neural constellation layout ------------------------------------

function layout3D({ list, parent, links }) {
  const n = list.length;
  let seed = 1337;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const z = new Float64Array(n);

  const kids = Array.from({ length: n }, () => []);
  parent.forEach((p, i) => p >= 0 && kids[p].push(i));
  const size = new Float64Array(n);
  const depth = new Float64Array(n);
  const count = (i) => (size[i] = 1 + kids[i].reduce((s, k) => s + count(k), 0));
  const deep = (i) => (depth[i] = kids[i].length ? 1 + Math.max(...kids[i].map(deep)) : 0);
  const roots = list.map((_, i) => i).filter((i) => parent[i] < 0);
  roots.forEach(count);
  roots.forEach(deep);

  const manualOf = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let p = i;
    while (p >= 0 && list[p].kind !== 1) p = parent[p];
    manualOf[i] = p;
  }

  const manualLinks = new Map();
  for (let j = 0; j < links.length; j += 2) {
    const ma = manualOf[links[j]];
    const mb = manualOf[links[j + 1]];
    if (ma < 0 || mb < 0 || ma === mb) continue;
    const key = ma < mb ? `${ma}:${mb}` : `${mb}:${ma}`;
    manualLinks.set(key, (manualLinks.get(key) || 0) + 1);
  }

  const domObjs = roots
    .map((d) => {
      const manuals = kids[d].filter((k) => list[k].kind === 1);
      const loose = kids[d].filter((k) => list[k].kind !== 1);
      const R = Math.max(95, 22 * Math.pow(size[d], 0.48));
      return { d, manuals, loose, R, x: 0, y: 0, z: 0 };
    })
    .sort((a, b) => size[b.d] - size[a.d]);

  domObjs.forEach((D, idx) => {
    if (idx === 0) {
      D.x = -D.R * 0.14;
      D.y = 0;
      D.z = 18;
    } else {
      const ang = ((idx - 1) / Math.max(1, domObjs.length - 1)) * Math.PI * 2 - 0.52;
      const dist = domObjs[0].R * 0.62 + D.R * 0.85 + 52;
      D.x = Math.cos(ang) * dist * 1.06;
      D.y = Math.sin(ang) * dist * 0.78;
      D.z = Math.sin(ang * 2 + 0.7) * 135 + (idx % 2 === 0 ? 40 : -45);
    }
  });

  for (let iter = 0; iter < 90; iter++) {
    for (const a of domObjs) {
      a.x *= 0.992; a.y *= 0.992; a.z *= 0.99;
    }
    for (let i = 0; i < domObjs.length; i++) {
      for (let j = i + 1; j < domObjs.length; j++) {
        const a = domObjs[i], b = domObjs[j];
        const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
        const dist = Math.hypot(dx, dy, dz) || 1;
        const minD = a.R + b.R + 26;
        if (dist < minD) {
          const push = (minD - dist) * 0.28;
          const ux = dx / dist, uy = dy / dist, uz = dz / dist;
          a.x -= ux * push; a.y -= uy * push; a.z -= uz * push * 0.55;
          b.x += ux * push; b.y += uy * push; b.z += uz * push * 0.55;
        }
      }
    }
  }

  const manualObjs = [];
  const manualById = new Map();
  for (const D of domObjs) {
    x[D.d] = D.x; y[D.d] = D.y; z[D.d] = D.z;
    const ms = [...D.manuals].sort((a, b) => size[b] - size[a]);
    const golden = Math.PI * (3 - Math.sqrt(5));
    ms.forEach((m, j) => {
      const r = Math.max(24, 9.5 * Math.sqrt(size[m]) + 10);
      const frac = ms.length <= 1 ? 0 : (j + 0.5) / ms.length;
      const shellR = ms.length <= 1 ? 0 : (0.34 + 0.66 * Math.sqrt(frac)) * (D.R * 0.86);
      const theta = j * golden + D.d * 0.7;
      const elev = Math.asin(Math.max(-0.85, Math.min(0.85, (rand() - 0.5) * 1.45)));
      const mo = {
        m,
        D,
        r,
        x: D.x + Math.cos(theta) * Math.cos(elev) * shellR,
        y: D.y + Math.sin(theta) * Math.cos(elev) * shellR * 0.86,
        z: D.z + Math.sin(elev) * shellR * 0.72,
      };
      manualObjs.push(mo);
      manualById.set(m, mo);
    });
  }

  for (let iter = 0; iter < 110; iter++) {
    const cooling = 1 - iter / 130;
    for (const a of manualObjs) {
      const dx = a.D.x - a.x, dy = a.D.y - a.y, dz = a.D.z - a.z;
      const dist = Math.hypot(dx, dy, dz) || 1;
      const target = a.D.R * 0.62;
      if (dist > target) {
        const pull = (dist - target) * 0.08 * cooling;
        a.x += (dx / dist) * pull; a.y += (dy / dist) * pull; a.z += (dz / dist) * pull;
      }
    }
    for (const [key, w] of manualLinks) {
      const [ma, mb] = key.split(":").map(Number);
      const a = manualById.get(ma), b = manualById.get(mb);
      if (!a || !b) continue;
      const sameDom = a.D === b.D;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const strength = Math.min(1, Math.log1p(w) * 0.14) * (sameDom ? 0.035 : 0.014) * cooling;
      a.x += dx * strength; a.y += dy * strength; a.z += dz * strength;
      b.x -= dx * strength; b.y -= dy * strength; b.z -= dz * strength;
    }
    for (let i = 0; i < manualObjs.length; i++) {
      for (let j = i + 1; j < manualObjs.length; j++) {
        const a = manualObjs[i], b = manualObjs[j];
        const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
        const dist = Math.hypot(dx, dy, dz) || 0.01;
        const pad = a.D === b.D ? 15 : 24;
        const minD = a.r + b.r + pad;
        if (dist < minD) {
          const push = (minD - dist) * 0.34;
          const ux = dx / dist, uy = dy / dist, uz = dz / dist;
          a.x -= ux * push; a.y -= uy * push; a.z -= uz * push;
          b.x += ux * push; b.y += uy * push; b.z += uz * push;
        }
      }
    }
  }

  for (const D of domObjs) {
    const ms = manualObjs.filter((m) => m.D === D);
    if (ms.length) {
      let cx = 0, cy = 0, cz = 0;
      for (const m of ms) { cx += m.x; cy += m.y; cz += m.z; }
      x[D.d] = D.x = cx / ms.length;
      y[D.d] = D.y = cy / ms.length;
      z[D.d] = D.z = cz / ms.length;
    }
  }

  const burst3D = (root, R) => {
    const D = Math.max(1, depth[root]);
    const turn = rand() * Math.PI * 2;
    const tilt = (rand() - 0.5) * 0.9;
    const cosT = Math.cos(tilt), sinT = Math.sin(tilt);
    const go = (i, a0, a1, lvl, elevBias) => {
      const ks = kids[i];
      if (!ks.length) return;
      const total = ks.reduce((s, k) => s + size[k], 0);
      let a = a0;
      for (let idx = 0; idx < ks.length; idx++) {
        const k = ks[idx];
        const share = ((a1 - a0) * size[k]) / total;
        const isLeaf = !kids[k].length;
        const mid = a + share * 0.5 + (isLeaf ? (rand() - 0.5) * Math.min(share * 0.72, 0.38) : 0);
        let r = R * Math.pow((lvl + 1) / D, 0.72);
        if (isLeaf) r *= D === 1 ? 0.38 + 0.65 * Math.sqrt(rand()) : 0.78 + rand() * 0.42;
        const elev = elevBias + (isLeaf ? (rand() - 0.5) * 1.15 : ((idx % 2 ? 1 : -1) * 0.32 + (rand() - 0.5) * 0.25));
        const clampedElev = Math.max(-1.15, Math.min(1.15, elev));
        const lx = Math.cos(mid + turn) * Math.cos(clampedElev) * r;
        const ly = Math.sin(mid + turn) * Math.cos(clampedElev) * r;
        const lz = Math.sin(clampedElev) * r * 0.85;
        x[k] = x[root] + lx;
        y[k] = y[root] + ly * cosT - lz * sinT;
        z[k] = z[root] + ly * sinT + lz * cosT;
        go(k, a, a + share, lvl + 1, clampedElev * 0.6);
        a += share;
      }
    };
    go(root, 0, Math.PI * 2, 0, 0);
  };

  for (const mo of manualObjs) {
    x[mo.m] = mo.x; y[mo.m] = mo.y; z[mo.m] = mo.z;
    burst3D(mo.m, mo.r * 1.05);
  }

  for (const D of domObjs) {
    D.loose.forEach((k, j) => {
      const ang = j * 2.39996;
      const r = 24 + 14 * Math.sqrt(j + 1);
      x[k] = D.x + Math.cos(ang) * r;
      y[k] = D.y + Math.sin(ang) * r;
      z[k] = D.z + Math.sin(j * 1.7) * 26;
      if (kids[k].length) burst3D(k, r * 0.45);
    });
  }

  let mx = 0, my = 0, mz = 0;
  for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; mz += z[i]; }
  mx /= n; my /= n; mz /= n;
  let maxR = 1;
  for (let i = 0; i < n; i++) {
    x[i] -= mx; y[i] -= my; z[i] -= mz;
    maxR = Math.max(maxR, Math.hypot(x[i], y[i], z[i]));
  }
  const scale = 1000 / maxR;
  const out = new Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = Math.round(x[i] * scale * 10) / 10;
    out[i * 3 + 1] = Math.round(y[i] * scale * 10) / 10;
    out[i * 3 + 2] = Math.round(z[i] * scale * 10) / 10;
  }
  return out;
}

async function buildData() {
  const t0 = Date.now();
  const g = await readCorpus();
  const pos3 = layout3D(g);
  const domains = DOMAIN_ORDER.filter((d) => g.list.some((n) => n.domain === d)).concat(
    [...new Set(g.list.map((n) => n.domain))].filter((d) => !DOMAIN_ORDER.includes(d)),
  );
  const data = {
    domains,
    ids: g.list.map((n) => n.id),
    titles: g.list.map((n) => n.title),
    summaries: g.list.map((n) => n.summary),
    kinds: g.list.map((n) => n.kind),
    dom: g.list.map((n) => domains.indexOf(n.domain)),
    parent: g.parent,
    links: g.links,
    pos3,
  };
  const manuals = g.list.filter((n) => n.kind === 1).length;
  if (manuals === 0 && !flag("--allow-empty")) {
    console.error(`No captured manuals found in ${corpus}.`);
    console.error("Run setup first (setup.ps1 on Windows, sh setup.sh on macOS/Linux), then launch the graph view again.");
    process.exit(1);
  }
  console.log(`Graph: ${g.list.length} pages, ${manuals} manuals, ${g.links.length / 2} links (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  return data;
}

function renderHtml(data) {
  const template = fs.readFileSync(path.join(vizDir, "template.html"), "utf8");
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  return template.replace("/*GRAPH_DATA*/null", () => json);
}

// ---- server ---------------------------------------------------------------------

function openBrowser(url) {
  const [cmd, a] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, a, { stdio: "ignore", detached: true }).unref();
  } catch {}
}

function serve(page, mode, { onClient, replayPayload } = {}) {
  const port = +opt("--port", 4646);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(page);
    }
    if (url.pathname === "/replay-data" && replayPayload) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      return res.end(JSON.stringify(replayPayload));
    }
    if (url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      send({ hello: mode });
      const ping = setInterval(() => res.write(": ping\n\n"), 15000);
      const stop = onClient ? (onClient(send) ?? (() => {})) : () => {};
      req.on("close", () => (clearInterval(ping), stop()));
      return;
    }
    res.writeHead(404).end();
  });
  server.on("error", (e) => {
    console.error(e.code === "EADDRINUSE" ? `Port ${port} is in use. Try --port ${port + 1}.` : e.message);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    const url = `http://localhost:${port}/`;
    console.log(`Graph view: ${url}  (Ctrl+C to stop)`);
    if (!flag("--no-open")) openBrowser(url);
  });
}

// ---- commands -------------------------------------------------------------------

const data = await buildData();
const index = createIndex(data.ids);

if (command === "sessions") {
  const list = findSessions(index, data.domains, 15);
  if (!list.length) {
    console.log("No local Claude Code or Codex sessions mention pi-knowledge yet.");
  } else {
    console.log(`Found ${list.length} recent corpus sessions:\n`);
    list.forEach((s, i) => {
      const when = new Date(s.mtime).toLocaleString();
      console.log(`  [${i + 1}] ${when}  (${s.reads} reads, ${s.peeks} peeks, ${s.eventsCount} events)`);
      if (s.prompt) console.log(`      Prompt: "${s.prompt}"`);
      console.log(`      File:   ${s.file}\n`);
    });
  }
} else if (command === "build") {
  const page = renderHtml(data);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, page);
  console.log(`Wrote ${path.relative(process.cwd(), outFile) || outFile}. Open it in a browser; it never leaves your computer.`);
} else if (command === "live") {
  const page = renderHtml(data);
  const clients = new Set();
  const feeds = new Map();
  const recent = [];
  watchLogs((f, o) => {
    if (!feeds.has(f)) {
      feeds.set(
        f,
        createFeed(index, data.domains, (e) => {
          e.at = Date.now();
          e.agent = agentOf(f);
          const summary =
            e.type === "prompt"
              ? `prompt: "${e.prompt.slice(0, 72)}"`
              : e.type === "answer"
                ? "answer synthesized"
                : `${e.tool || "tool"} (${e.items?.length || 0} pages${e.scan?.length ? `, scan: ${e.scan.join(",")}` : ""})`;
          console.log(`[live · ${e.agent}] ${summary}`);
          recent.push(e);
          while (recent.length > 15) recent.shift();
          for (const c of clients) c(e);
        }),
      );
    }
    feeds.get(f).line(o);
  });
  console.log("Watching local Claude Code & Codex sessions. Ask your agent a PI System question.");
  serve(page, { mode: "live" }, {
    onClient: (send) => {
      clients.add(send);
      const cutoff = Date.now() - 30000;
      for (const e of recent) if (e.at >= cutoff) send(e);
      return () => clients.delete(send);
    },
  });
} else if (command === "replay") {
  const page = renderHtml(data);
  const named = args[0] && !args[0].startsWith("--") ? path.resolve(args[0]) : null;
  let file = named;
  if (!file) {
    const found = findSessions(index, data.domains, 12);
    file = (found.find((s) => s.reads > 0) ?? found[0])?.file ?? null;
  }
  if (!file || !fs.existsSync(file)) {
    console.error(named ? `Not found: ${named}` : "No session log mentions pi-knowledge yet. Run `sessions` or ask your agent a PI question.");
    process.exit(1);
  }
  const rawEvents = sessionEvents(file, index, data.domains);
  if (!rawEvents.length) {
    console.error(`That session never touched the corpus: ${file}`);
    process.exit(1);
  }
  const MAX_GAP = 2.4;
  const MIN_GAP = 0.45;
  let tSec = 0.6;
  const timeline = rawEvents.map((e, i) => {
    if (i > 0) {
      const dt = Math.max(0, (e.at - rawEvents[i - 1].at) / 1000);
      const cap = e.type === "prompt" ? 1.8 : e.type === "answer" ? 1.6 : MAX_GAP;
      tSec += Math.max(e.type === "prompt" ? 0.5 : MIN_GAP, Math.min(dt, cap));
    }
    return { ...e, t: Math.round(tSec * 100) / 100 };
  });
  const duration = Math.round((tSec + 4.5) * 100) / 100;
  const speed = +opt("--speed", 1);
  const loop = flag("--loop");
  console.log(`Replaying ${timeline.length} events (${duration.toFixed(1)}s timeline) from ${file}`);
  serve(page, { mode: "replay", speed, loop }, {
    replayPayload: { file: path.basename(file), duration, speed, loop, events: timeline },
  });
} else {
  console.error(`Unknown command "${command}". Use: build, live, replay, or sessions.`);
  process.exit(1);
}
