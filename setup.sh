#!/bin/sh
# Build (or update) the local PI knowledge corpus on macOS or Linux.
#   sh setup.sh              capture what's missing, then link, catalog and check
#   sh setup.sh update       capture manuals re-published since (--all: everything)
#   sh setup.sh summaries    optional: add summaries with your own API key
#   sh setup.sh graph live   optional: watch your agent move through the docs
# Uses Node 24.6+ if you have it. Otherwise downloads a private copy into
# .runtime/ (nothing is installed; delete the folder to remove it).
set -eu
cd "$(dirname "$0")"

VERSION=v24.23.0
new_enough() {
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=6)?0:1)' >/dev/null 2>&1
}

get_node() {
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) name=darwin-arm64 sum=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6 ;;
    Darwin/x86_64) name=darwin-x64 sum=fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666 ;;
    Linux/x86_64) name=linux-x64 sum=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a ;;
    Linux/aarch64|Linux/arm64) name=linux-arm64 sum=bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd ;;
    *) echo "No Node download for this system. Install Node 24.6 or newer and run setup again." >&2; exit 1 ;;
  esac
  dir="node-$VERSION-$name"
  url="https://nodejs.org/dist/$VERSION/$dir.tar.gz"
  echo "Downloading Node $VERSION from nodejs.org ..."
  mkdir -p .runtime
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o .runtime/node.tgz "$url"
  else wget -q -O .runtime/node.tgz "$url"
  fi || { echo "Download failed: $url
Install Node 24.6 or newer yourself and run setup again." >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum .runtime/node.tgz)
  else got=$(shasum -a 256 .runtime/node.tgz)
  fi
  if [ "${got%% *}" != "$sum" ]; then
    rm -f .runtime/node.tgz
    echo "The download's checksum is wrong, so it was deleted. Run setup again." >&2
    exit 1
  fi
  tar -xzf .runtime/node.tgz -C .runtime --strip-components=2 "$dir/bin/node"
  rm -f .runtime/node.tgz
}

if [ -z "${FORCE_PRIVATE_NODE:-}" ] && command -v node >/dev/null 2>&1 && new_enough node; then NODE=node
else
  NODE=./.runtime/node
  if [ ! -x "$NODE" ] || ! new_enough "$NODE"; then get_node; fi
fi

# honor HTTPS_PROXY, and company certificates in the system store
export NODE_USE_ENV_PROXY=1 NODE_USE_SYSTEM_CA=1
exec "$NODE" tools/build.mjs "$@"
