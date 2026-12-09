#!/bin/bash
set -eu
dir="$(cd "$(dirname "$0")" && pwd)"
for node in "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME/.volta/bin/node"; do
  [[ -x "$node" ]] || continue
  if "$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>=24 || a===22 && b>=19 ? 0 : 1)'; then
    exec "$node" "$dir/ai-sm.mjs" "$@"
  fi
done
echo "请先安装 Node.js，再重新打开。已装 Homebrew 的用户可运行：brew install node" >&2
exit 22
