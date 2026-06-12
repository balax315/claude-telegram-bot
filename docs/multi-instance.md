# 多实例 Bot 部署指南

## 背景

默认情况下，bot 只能跑一个实例。因为所有临时文件都写在 `/tmp` 的固定路径下，多个进程会互相覆盖数据。

本次改动通过 `BOT_INSTANCE_ID` 环境变量，让每个实例拥有独立的临时目录，从而支持多 bot 并行运行。

---

## 原理

### 改动前：所有实例共享同一组文件

```
/tmp/claude-telegram-session.json   ← 对话历史（/resume 用）
/tmp/claude-telegram-restart.json   ← /restart 命令信号
/tmp/claude-telegram-audit.log      ← 审计日志
/tmp/telegram-bot/                  ← 下载的图片、文件、语音
/tmp/ask-user-*.json                ← MCP ask-user 按钮交互
/tmp/send-file-*.json               ← MCP send-file 文件发送
```

两个 bot 同时写 `session.json`，会互相覆盖对话历史。`ask-user-*.json` 会被错误的实例消费。

### 改动后：每个实例独立一个目录

设置 `BOT_INSTANCE_ID=dev` 后，所有临时文件存入 `/tmp/claude-telegram-dev/`：

```
/tmp/claude-telegram-dev/
├── session.json
├── restart.json
├── audit.log
├── downloads/
├── ask-user-*.json
└── send-file-*.json
```

不同实例的文件完全隔离，互不干扰。

---

## 对现有 bot 的影响

### 不设 BOT_INSTANCE_ID 时

默认值为 `"default"`，临时目录为 `/tmp/claude-telegram-default/`。

**路径变了**，所以重启后 `/resume` 找不到旧的会话文件。但正常发消息、新建对话完全不受影响。

### 想保留旧会话历史？

重启前手动迁移：

```bash
mkdir -p /tmp/claude-telegram-default/downloads
mv /tmp/claude-telegram-session.json /tmp/claude-telegram-default/session.json 2>/dev/null
mv /tmp/claude-telegram-restart.json /tmp/claude-telegram-default/restart.json 2>/dev/null
mv /tmp/claude-telegram-audit.log /tmp/claude-telegram-default/audit.log 2>/dev/null
```

不迁移也没关系，只是旧的 `/resume` 列表会清空。

---

## 现有启动脚本解析

当前通过 `start-v2rayn.sh` 启动，流程如下：

```
┌─────────────────────────────────────────────────────────┐
│  start-v2rayn.sh                                        │
│                                                         │
│  1. 设置代理                                             │
│     HTTPS_PROXY=http://127.0.0.1:10808                  │
│     （让 Telegram API 请求走 v2rayN）                     │
│                                                         │
│  2. 启动本地 API 代理（api-proxy.ts）                     │
│     监听 127.0.0.1:18090                                │
│     作用：把 Anthropic SDK 认证头转换成 ppio 格式          │
│     注意：代理本身不走梯子（直连 ppio 国内服务器）          │
│                                                         │
│  3. 配置 bot 使用本地代理                                 │
│     ANTHROPIC_BASE_URL=http://127.0.0.1:18090           │
│                                                         │
│  4. 启动 bot 本体                                        │
│     bun run src/index.ts                                │
└─────────────────────────────────────────────────────────┘
```

网络请求路径：

```
Telegram API  ──→  v2rayN 代理 (10808)  ──→  Telegram 服务器
Claude API    ──→  本地代理 (18090)      ──→  ppio 国内服务器
```

---

## 多实例部署

### 方案概览

每个 bot 需要：
- 不同的 `TELEGRAM_BOT_TOKEN`（去 @BotFather 创建新 bot）
- 不同的 `BOT_INSTANCE_ID`（隔离临时文件）
- 不同的 `PROXY_PORT`（API 代理端口，避免冲突）
- 其余配置可以共享（代理地址、API Key 等）

### 第一步：给现有 bot 加上 INSTANCE_ID

编辑 `start-v2rayn.sh`，在 `bun run src/index.ts` 之前加一行：

```bash
export BOT_INSTANCE_ID=main
```

### 第二步：创建第二个 bot 的启动脚本

复制 `start-v2rayn.sh` 为 `start-bot2.sh`，修改三处：

```bash
#!/bin/bash
export HTTPS_PROXY=http://127.0.0.1:10808
export HTTP_PROXY=http://127.0.0.1:10808

cd "$(dirname "$0")"

# API 代理 —— 改用不同端口
HTTPS_PROXY="" HTTP_PROXY="" \
PPIO_API_KEY=sk-xxx \
PPIO_API_URL=http://model.mify.ai.srv/anthropic \
PROXY_PORT=18091 \                          # ← 改1：不同端口
~/.bun/bin/bun run api-proxy.ts &
PROXY_PID=$!
sleep 1

export ANTHROPIC_BASE_URL=http://127.0.0.1:18091   # ← 对应新端口
export ANTHROPIC_API_KEY=sk-xxx
export ANTHROPIC_DEFAULT_SONNET_MODEL=ppio/pa/claude-opus-4-6

export BOT_INSTANCE_ID=bot2                         # ← 改2：不同实例 ID
export TELEGRAM_BOT_TOKEN=<第二个 bot 的 token>       # ← 改3：不同 token

trap "kill $PROXY_PID 2>/dev/null" EXIT

~/.bun/bin/bun run src/index.ts
```

### 第三步：启动

两个终端分别运行：

```bash
# 终端 1
./start-v2rayn.sh

# 终端 2
./start-bot2.sh
```

或者都后台运行：

```bash
./start-v2rayn.sh &
./start-bot2.sh &
```

### 验证

```bash
# 检查两个实例的临时目录都已创建
ls /tmp/claude-telegram-main/
ls /tmp/claude-telegram-bot2/

# 分别给两个 Telegram bot 发消息，确认各自独立响应
```

---

## 可选配置

每个实例可以有不同的工作目录和权限范围：

| 环境变量 | 用途 | 示例 |
|---|---|---|
| `BOT_INSTANCE_ID` | 实例标识，隔离临时文件 | `dev`、`notes`、`research` |
| `TELEGRAM_BOT_TOKEN` | 对应的 Telegram bot | 从 @BotFather 获取 |
| `CLAUDE_WORKING_DIR` | bot 的默认工作目录 | `~/Projects`、`~/Documents/Obsidian` |
| `TELEGRAM_ALLOWED_USERS` | 允许使用的 Telegram 用户 | 可以不同人用不同 bot |
| `ALLOWED_PATHS` | 限制 bot 能访问的路径 | 按需限制每个 bot 的权限 |

共享的配置（所有实例相同）：
- `ANTHROPIC_API_KEY` — 同一个 API 账号
- `OPENAI_API_KEY` — 语音转写用
- `HTTPS_PROXY` / `HTTP_PROXY` — 网络代理

---

## MCP 服务配置

如果使用了 ask-user 或 send-file MCP 服务，需要在 `mcp-config.ts` 中传递 `BOT_TMP_DIR` 环境变量，让 MCP 服务把请求文件写到正确的实例目录：

```typescript
"ask-user": {
  command: "bun",
  args: ["run", `${REPO_ROOT}/ask_user_mcp/server.ts`],
  env: {
    BOT_TMP_DIR: `/tmp/claude-telegram-${process.env.BOT_INSTANCE_ID || "default"}`
  }
},
"send-file": {
  command: "bun",
  args: ["run", `${REPO_ROOT}/send_file_mcp/server.ts`],
  env: {
    BOT_TMP_DIR: `/tmp/claude-telegram-${process.env.BOT_INSTANCE_ID || "default"}`
  }
}
```

不配置的话 MCP 服务会默认写到 `/tmp/`，多实例下可能被错误的 bot 消费。
