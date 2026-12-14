#!/bin/sh
# Launch the live 3D PI System Knowledge Graph viewer on macOS or Linux.
#   sh viz/live.sh
#   sh viz/live.sh --port 4647
#   sh viz/live.sh --corpus path/to/pi-knowledge
set -eu

VIZ_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$VIZ_DIR")"

has_viz_node() {
  "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1
}

if [ -x "$REPO_DIR/.runtime/node" ] && has_viz_node "$REPO_DIR/.runtime/node"; then
  exec "$REPO_DIR/.runtime/node" "$VIZ_DIR/graph.mjs" live "$@"
elif command -v node >/dev/null 2>&1 && has_viz_node node; then
  exec node "$VIZ_DIR/graph.mjs" live "$@"
else
  exec sh "$REPO_DIR/setup.sh" graph live "$@"
fi
