#!/bin/bash
# 本机装机：把刚构建的包交给工具间唯一装机入口（固定证书重签、核验、可回滚）。不自己复制、不自己签名。
set -euo pipefail
INSTALLER="$HOME/Documents/工具间/tools/ccquota-装机.sh"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-}"
if [ -z "$APP" ]; then
  for c in "$ROOT/src-tauri/target/release/bundle/macos/CC Quota.app" \
           "$ROOT/src-tauri/target/universal-apple-darwin/release/bundle/macos/CC Quota.app"; do
    if [ -d "$c" ]; then APP="$c"; break; fi
  done
fi
[ -n "$APP" ] && [ -d "$APP" ] || { echo "找不到构建好的 CC Quota.app；先 npm run tauri build，或把路径作参数传入。" >&2; exit 1; }
[ -f "$INSTALLER" ] || { echo "本机没有工具间装机脚本：$INSTALLER" >&2; exit 1; }
exec bash "$INSTALLER" "$APP"
