#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash menubar/build.sh
out=release/AI-Session-Manager
mkdir -p release
stage=$(mktemp -d release/.build.XXXXXX)
trap 'rm -rf "$stage"' EXIT
dir="$stage/AI-Session-Manager"
mkdir "$dir"
app='AI Session Manager.app'
ditto --norsrc --noextattr "menubar/build/$app" "$dir/$app"
cat > "$dir/一键安装并自动扫描.command" <<'INSTALL'
#!/bin/bash
set -eu
cd "$(dirname "$0")"
app='AI Session Manager.app'
run="$app/Contents/Resources/runtime/bin/run-local.sh"
bash "$run" install --mode enforce
bash "$run" dry-run
bash "$run" doctor
bash "$run" sessions --sort size
open "$HOME/Applications/$app" --args --overview
INSTALL
cat > "$dir/完全卸载.command" <<'REMOVE'
#!/bin/bash
set -eu
cd "$(dirname "$0")"
bash 'AI Session Manager.app/Contents/Resources/runtime/bin/run-local.sh' uninstall --keep-data
REMOVE
chmod +x "$dir/"*.command
printf '%s\n' '# 开始使用' '需要 macOS 14 或更新版本，以及 Node.js 22.19（22 系列）或 24 以上。' '解压后，双击「一键安装并自动扫描」。首次扫描只统计已有对话，不移动文件。' '从菜单栏打开「全部对话」，选择「按占用空间」。' '退出使用时，双击「完全卸载」。对话和管理记录会保留。' > "$dir/使用说明.md"
node --input-type=module - "$dir" <<'CHECK'
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const root=process.argv[2];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const homeRe = new RegExp(esc(os.homedir()));
for (const rel of fs.readdirSync(root,{recursive:true})) {
 const file=path.join(root,rel), st=fs.lstatSync(file);
 if (st.isSymbolicLink() || /(?:^|\/)(?:node_modules|tests|\.git)(?:\/|$)|\.sqlite(?:$|[-.])|\.bak(?:$|\.)|csrfToken/.test(rel) || homeRe.test(rel)) throw Error(rel);
 if (!st.isFile()) continue;
 const data=fs.readFileSync(file).toString('latin1');
 if (/csrfToken/.test(data) || homeRe.test(data)) throw Error('发现不应分发的内容：'+rel);
}
CHECK
codesign --verify --deep --strict "$dir/$app"
ditto -c -k --norsrc --noextattr --keepParent "$dir" "$stage/package.zip"
rm -rf "$out"
mv "$dir" "$out"
mv "$stage/package.zip" release/AI-Session-Manager-macOS.zip
echo "已检查分发文件。"
