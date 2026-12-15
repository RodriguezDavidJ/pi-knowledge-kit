// http.mjs — paced fetch with timeout, retry and backoff for the docs API.
//
// Retries network errors, timeouts, 408, 429 and 5xx, and replies that are not
// JSON (a proxy or sign-in page). A 404 means the page does not exist at the
// source: NotFoundError, at once. Requests are made one at a time by the
// callers, with a short pause between them. Keep it that way; this is someone
// else's server.

export const API = process.env.PI_DOCS_API ?? "https://docs-be.aveva.com"; // override is for tests

const ATTEMPTS = 4;
const RETRY_BASE_MS = Number(process.env.PI_DOCS_RETRY_MS ?? 1000); // waits 1x, 3x, 9x
const PAUSE_MS = Number(process.env.PI_DOCS_PAUSE_MS ?? 100); // override is for tests
const TIMEOUT_MS = 60_000;
const USER_AGENT = "docs-capture/1.0";

export class NotFoundError extends Error {}
export class RobotsError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))); // a negative delay makes Node print a warning

let lastRequest = 0;

async function get(url, accept, read) {
  let last;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) await sleep(RETRY_BASE_MS * 3 ** (attempt - 1));
    await sleep(lastRequest + PAUSE_MS - Date.now());
    let res;
    try {
      res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return await read(res);
    } catch (e) {
      const code = e.cause?.code ?? e.code;
      last = new Error(`${e.name === "SyntaxError" ? "reply was not JSON" : e.message}${code ? ` (${code})` : ""} ${url}`);
      continue;
    } finally {
      lastRequest = Date.now();
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) throw new NotFoundError(`404 ${url}`);
    last = Object.assign(new Error(`${res.status} ${url}`), { status: res.status });
    if (res.status !== 408 && res.status !== 429 && res.status < 500) break; // retrying won't help
    const wait = Number(res.headers.get("retry-after"));
    if (wait > 0) await sleep(Math.min(wait, 120) * 1000);
  }
  throw last;
}

export const getJSON = (url) => get(url, "application/json", (r) => r.json());

// When the site itself is failing (no answer, 5xx, 429 after its Retry-After),
// wait and try again a few times before giving up: 1, 5 and 15 minutes. A 403
// is a refusal, not an outage, so it is not waited out.
const COOLDOWNS_MS = (process.env.PI_DOCS_COOLDOWN_MS ?? "60000,300000,900000").split(",").map(Number); // override is for tests
export const refused = (e) => e?.status === 403 || e?.status === 429;
const transient = (e) => !(e instanceof NotFoundError || e instanceof RobotsError) && (!e?.status || e.status === 408 || e.status === 429 || e.status >= 500);
const forHumans = (ms) => (ms >= 60_000 ? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}` : `${ms / 1000} s`);

export async function patiently(fn, first) {
  let e = first;
  for (const [i, ms] of COOLDOWNS_MS.entries()) {
    if (!transient(e)) throw e;
    console.error(`  The docs site is failing (${e.status ? `HTTP ${e.status}` : "no usable answer"}). Waiting ${forHumans(ms)}, then trying again (${i + 1} of ${COOLDOWNS_MS.length}) ...`);
    await sleep(ms);
    try {
      return await fn();
    } catch (err) {
      e = err;
    }
  }
  throw e;
}

export const getJSONPatiently = (url) => getJSON(url).catch((e) => patiently(() => getJSON(url), e));

// Throws RobotsError if robots.txt disallows the API for us. Longest matching
// rule wins, Allow on a tie (RFC 9309). No robots.txt (any 4xx) means no rules.
export async function checkRobots(path = "/api/bundle/") {
  let text;
  try {
    text = await get(`${API}/robots.txt`, "text/plain", (r) => r.text());
  } catch (e) {
    if (e instanceof NotFoundError || (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429)) return;
    throw e;
  }
  if (!robotsAllow(text, path)) throw new RobotsError(`${API}/robots.txt no longer allows ${path}`);
}

export function robotsAllow(text, path, agent = USER_AGENT.split("/")[0]) {
  const groups = []; // { agents, rules }
  let open = false; // consecutive User-agent lines share a group
  for (const raw of text.split("\n")) {
    const m = raw.replace(/#.*/, "").match(/^\s*(user-agent|allow|disallow)\s*:\s*(.*?)\s*$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "user-agent") {
      if (!open) groups.push({ agents: [], rules: [] });
      open = true;
      groups.at(-1).agents.push(m[2].toLowerCase());
    } else {
      open = false;
      if (m[2]) groups.at(-1)?.rules.push({ allow: key === "allow", pattern: m[2] });
    }
  }
  const mine = groups.filter((g) => g.agents.includes(agent));
  const rules = (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  let best = null;
  for (const r of rules) {
    const end = r.pattern.endsWith("$");
    const re = (end ? r.pattern.slice(0, -1) : r.pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    if (!new RegExp(`^${re}${end ? "$" : ""}`).test(path)) continue;
    if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
  }
  return !best || best.allow;
}
