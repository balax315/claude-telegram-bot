#!/bin/bash
# 用法: ./start-clash.sh [instance] [--dev]
#   ./start-clash.sh              →  bot1 生产模式
#   ./start-clash.sh bot2         →  bot2 生产模式
#   ./start-clash.sh --dev        →  bot1 调试模式（代码改动自动重载）
#   ./start-clash.sh bot2 --dev   →  bot2 调试模式
#
# 与 start.sh 的唯一区别：走 Clash 代理（7890），而非 v2rayN（10808）

set -euo pipefail

# 解析参数：支持任意顺序的 instance 和 --dev
DEV_MODE=false
INSTANCE="bot1"

for arg in "$@"; do
  case "$arg" in
    --dev) DEV_MODE=true ;;
    *)     INSTANCE="$arg" ;;
  esac
done

ENV_FILE=".env.${INSTANCE}"

cd "$(dirname "$0")"

if [ ! -f "$ENV_FILE" ]; then
  echo "❌ 找不到配置文件: $ENV_FILE"
  echo "用法: ./start-clash.sh <instance> [--dev]  (如: bot1, bot2)"
  exit 1
fi

# 1. 加载配置：先公共，再实例（实例覆盖公共）
set -a
source .env
source "$ENV_FILE"
set +a

# 2. 设置 Telegram 代理（Clash 端口 7890）
export https_proxy=http://127.0.0.1:7890
export http_proxy=http://127.0.0.1:7890
export all_proxy=socks5://127.0.0.1:7890
export HTTPS_PROXY=http://127.0.0.1:7890
export HTTP_PROXY=http://127.0.0.1:7890
export ALL_PROXY=socks5://127.0.0.1:7890

# 3. 选择运行命令：调试模式用 --watch 自动重载
if [ "$DEV_MODE" = true ]; then
  BUN_CMD="$HOME/.bun/bin/bun --watch run"
  echo "🔧 调试模式：代码改动将自动重载"
else
  BUN_CMD="$HOME/.bun/bin/bun run"
fi

# 4. 启动 API 代理（不走梯子，直连 ppio）
https_proxy="" http_proxy="" all_proxy="" HTTPS_PROXY="" HTTP_PROXY="" ALL_PROXY="" \
$BUN_CMD api-proxy.ts &
PROXY_PID=$!
sleep 1

# 5. 清理：退出时杀掉 API 代理
trap "kill $PROXY_PID 2>/dev/null" EXIT

echo "🚀 启动实例: $INSTANCE (端口: $PROXY_PORT) [Clash 代理]$([ "$DEV_MODE" = true ] && echo " [DEV]")"
$BUN_CMD src/index.ts
