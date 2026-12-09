#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME="AI Session Manager.app"
EXEC_NAME="ai-session-manager-menubar"
APP_DIR="${SCRIPT_DIR}/build/${APP_NAME}"
MACOS_DIR="${APP_DIR}/Contents/MacOS"
RESOURCES_DIR="${APP_DIR}/Contents/Resources"
BIN_PATH="${MACOS_DIR}/${EXEC_NAME}"

ARCH="$(uname -m)"
TARGET="${ARCH}-apple-macosx14.0"
# ~/.cache may be read-only in sandboxed builds; keep the module cache inside the project.
MODULE_CACHE="${SCRIPT_DIR}/build/.swift-module-cache"
mkdir -p "${MODULE_CACHE}"

ROOT="$(dirname "$SCRIPT_DIR")"
npm --prefix "$ROOT" run build
npm --prefix "$ROOT/packages/dsh-bridge-plugin" run build
rm -rf "$APP_DIR"
mkdir -p "${MACOS_DIR}"
cp "${SCRIPT_DIR}/Info.plist" "${APP_DIR}/Contents/Info.plist"
printf 'APPL????' > "${APP_DIR}/Contents/PkgInfo"

# Use the shipped icon without rewriting source resources.
mkdir -p "${RESOURCES_DIR}"
cp "${SCRIPT_DIR}/Resources/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"

for ARCH in arm64 x86_64; do
TARGET="${ARCH}-apple-macosx14.0"
/usr/bin/swiftc \
  -O \
  -module-cache-path "${MODULE_CACHE}" \
  -target "${TARGET}" \
  -framework AppKit \
  -framework Foundation \
  -framework SwiftUI \
  "${SCRIPT_DIR}/Sources/Theme.swift" \
  "${SCRIPT_DIR}/Sources/Models.swift" \
  "${SCRIPT_DIR}/Sources/IPCClient.swift" \
  "${SCRIPT_DIR}/Sources/AppStore.swift" \
  "${SCRIPT_DIR}/Sources/MainWindowView.swift" \
  "${SCRIPT_DIR}/Sources/OverviewAndOrphansViews.swift" \
  "${SCRIPT_DIR}/Sources/SessionsActionsSettingsViews.swift" \
  "${SCRIPT_DIR}/Sources/MenuBarController.swift" \
  "${SCRIPT_DIR}/Sources/main.swift" \
  -o "${SCRIPT_DIR}/build/menu-$ARCH"
/usr/bin/swiftc -O -module-cache-path "${MODULE_CACHE}" -target "${TARGET}" "${SCRIPT_DIR}/Sources/NativeHelper.swift" -o "${SCRIPT_DIR}/build/helper-$ARCH"
done
lipo -create "$SCRIPT_DIR/build/menu-arm64" "$SCRIPT_DIR/build/menu-x86_64" -output "$BIN_PATH"
lipo -create "$SCRIPT_DIR/build/helper-arm64" "$SCRIPT_DIR/build/helper-x86_64" -output "$SCRIPT_DIR/build/aism-native"
chmod +x "$BIN_PATH"
mkdir -p "${APP_DIR}/Contents/Helpers"
cp "${SCRIPT_DIR}/build/aism-native" "${APP_DIR}/Contents/Helpers/aism-native"

runtime="$RESOURCES_DIR/runtime"
plugin="packages/dsh-bridge-plugin"
mkdir -p "$runtime"/{bin,config,dist} "$runtime/$plugin/lib"
cp "$ROOT/package.json" "$runtime/"
cp "$ROOT/bin/"{ai-sm.mjs,run-local.sh} "$runtime/bin/"
cp "$ROOT/config/agent-file-policy.md" "$runtime/config/"
cp "$ROOT/$plugin/"{package.json,cordis.patch.yml} "$runtime/$plugin/"
rsync -a --include='*/' --include='*.js' --exclude='*' "$ROOT/dist/" "$runtime/dist/"
rsync -a --include='*/' --include='*.js' --exclude='*' "$ROOT/$plugin/lib/" "$runtime/$plugin/lib/"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "${APP_DIR}" >/dev/null 2>&1
fi

echo "Built: ${APP_DIR}"
