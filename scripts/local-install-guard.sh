#!/bin/bash
# 维护者本机闸（G-023）：CC Quota 本机安装只许走工具间装机脚本（固定证书签名）。
# npm 在每次 `npm run tauri …` 之后自动跑本脚本（posttauri）。CI 或别人机器上没有装机脚本，直接放行。
set -u
INSTALLER="$HOME/Documents/工具间/tools/ccquota-装机.sh"
APP="/Applications/CC Quota.app"
if [ -n "${CI:-}" ] || [ "$(uname -s)" != "Darwin" ] || [ ! -f "$INSTALLER" ]; then
  exit 0
fi
echo "CC Quota 本机安装只许：bash \"$INSTALLER\" \"<新构建的 CC Quota.app>\"（不许 cp/ditto/codesign --sign - 手装）。"
if [ -d "$APP" ] && codesign -dvv "$APP" 2>&1 | grep -q '^Signature=adhoc'; then
  echo "❌ $APP 现在是 ad-hoc 签名：有人绕过了装机脚本，系统权限会反复弹。先正常退出 CC Quota，再跑：bash \"$INSTALLER\"" >&2
  exit 1
fi
exit 0
