// check-release.mjs — refuse to publish captured docs, keys or personal paths.
// Looks at every file git tracks or has staged. Exit 1 on any finding.
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const files = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
const HANDWRITTEN = /^pi-knowledge\/(README\.md|[^/]+\/index\.md)$/;
const bad = [];
for (const f of files) {
  if (f.startsWith("pi-knowledge/") && !HANDWRITTEN.test(f)) bad.push(`${f}: not a hand-written corpus file`);
  if (f === "graph.html" || f === "viz/graph.html") bad.push(`${f}: built from the captured docs`);
  if (/(^|\/)\.env$/.test(f) || /^tools\/(maps|state)\/|^viz\/\.cache\/|^\.runtime\//.test(f)) bad.push(`${f}: local file`);
  if (f.startsWith("tools/node_modules/") || !existsSync(repo + f)) continue;
  const text = readFileSync(repo + f, "utf8");
  if (/^---\n[\s\S]*?^capture_status: "/m.test(text.replaceAll("\r\n", "\n")) && text.startsWith("---")) bad.push(`${f}: captured page`);
  if (/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/.test(text)) bad.push(`${f}: looks like an API key`);
  if (/[A-Z]:[\\/]+Users[\\/]+\w|\/(Users|home)\/\w+\//i.test(text)) bad.push(`${f}: personal path`);
}
if (bad.length) {
  console.error(`NOT publishable (${bad.length}):\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
console.log(`OK: ${files.length} tracked files, none captured.`);
