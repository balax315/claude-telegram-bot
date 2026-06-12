# Dreaming + 记忆系统实现方案

> 参考 OpenClaw 的记忆架构，为 claude-telegram-bot 设计一套简化但实用的记忆系统 + 梦境日记功能。

---

## 一、现状分析

### 我们已经有的
- Obsidian Vault 作为工作目录，CLAUDE.md 里定义了日记、待办等文件规范
- Claude 每次对话能读写 Vault 里的文件（日记、笔记等）
- 但**对话之间没有记忆**——每次新会话，Claude 不知道之前聊过什么（除非手动 /resume）

### 缺什么
- 没有自动的记忆系统——Claude 不会主动搜索之前的对话内容
- 没有长期记忆文件——重要的事实、偏好散落在各个日记里
- 没有定时任务——无法自动做记忆整理和梦境生成

---

## 二、整体架构

```
用户发消息
    ↓
系统提示词注入 MEMORY.md 内容（让 Claude "记得"你）
    ↓
Claude 回复，同时把重要内容写入 memory/YYYY-MM-DD.md
    ↓
每天凌晨 3:00，定时任务启动：
    ├── 1. 记忆整理：读取近几天的日记和 memory 文件，提炼到 MEMORY.md
    └── 2. 梦境生成：把当天的记忆片段交给 Claude，生成诗意的梦境日记 → DREAMS.md
```

---

## 三、分期实现

### 第一期：基础记忆 + 梦境日记 ⭐（先做这个）

#### 1. 新增文件：`src/scheduler.ts` — 定时任务调度器

```typescript
// 功能：
// - 每分钟检查一次当前时间
// - 到达设定时间（默认 03:00）时触发 dreaming 流程
// - 支持 .env 配置：DREAMING_ENABLED, DREAMING_HOUR, DREAMING_MINUTE

// 实现方式：
// - setInterval 每 60 秒检查一次
// - 记录上次执行日期，防止同一天重复执行
// - 执行时调用 dreaming.ts 的主函数
```

#### 2. 新增文件：`src/dreaming.ts` — 梦境生成核心

```typescript
// 功能：
// - 读取当天和最近 2 天的日记（📅 日记/YYYY-MM-DD.md）
// - 读取 memory/ 目录下最近的记忆文件（如果有的话）
// - 提取关键片段（每篇最多取 12 条）
// - 构建 prompt，让 Claude 用诗意的方式写一篇梦境日记
// - 把生成的内容追加到 DREAMS.md

// 梦境生成 prompt（参考 OpenClaw）：
// "你在写一本梦境日记。用第一人称写一篇。
//  像一个恰好会编程的诗人——感性、温暖、偶尔幽默。
//  把技术和温柔混在一起：代码与星座，API与午后的光。
//  80-180字，不要用markdown格式，就是流动的散文。"

// Claude 调用方式：
// - 用现有的 Agent SDK（query 函数）
// - 新建一个独立的 session，不影响主对话
// - 用完即删，不保留 session
```

#### 3. 新增文件：`src/memory.ts` — 记忆管理

```typescript
// 功能：
// - readMemory(): 读取 MEMORY.md，供系统提示词注入
// - appendMemory(content): 追加内容到 MEMORY.md
// - readRecentDiaries(days): 读取最近 N 天的日记文件
// - extractSnippets(content): 从日记中提取关键片段

// MEMORY.md 路径：Obsidian Vault 根目录
// 格式：
// # Long-Term Memory
//
// ## 关于我
// - 姓名：刘云松，27岁，小米后端开发
// - （从 CLAUDE.md 迁移核心信息）
//
// ## 近期重要事项
// - 2026-04-09: 知乎 offer 通过，薪资谈判中
// - 2026-04-17: 状态低落，建议就医
//
// ## 偏好和习惯
// - 火箭发动机型人格，0和1模式
// - 独居时状态差，有人在场时好
```

#### 4. 修改文件：`src/session.ts` — 注入记忆到系统提示词

```typescript
// 修改 sendMessageStreaming 方法：
// - 在构建 options 时，把 MEMORY.md 的内容注入到 systemPrompt
// - 格式：SAFETY_PROMPT + "\n\n" + memoryContent
// - 只在新会话开始时注入（isNewSession 时）
// - MEMORY.md 内容截断到 2000 字以内，避免 token 浪费
```

#### 5. 修改文件：`src/index.ts` — 启动调度器

```typescript
// 在 bot 启动后，初始化 scheduler
// import { startScheduler } from "./scheduler";
// startScheduler();
```

#### 6. 修改文件：`src/config.ts` — 新增配置项

```typescript
// 新增环境变量：
// DREAMING_ENABLED=true          // 是否启用梦境功能
// DREAMING_HOUR=3                // 触发小时（0-23）
// DREAMING_MINUTE=0              // 触发分钟（0-59）
// DREAMING_LOOKBACK_DAYS=3       // 回看几天的日记
// DREAMING_LANGUAGE=zh           // 梦境日记语言（zh/en）
// MEMORY_INJECTION_ENABLED=true  // 是否在对话中注入记忆
```

#### 7. DREAMS.md 格式

```markdown
# 梦境日记

---

*2026年4月17日 03:00*

（AI 生成的诗意梦境内容...把当天的日记内容用比喻重新叙述）

---

*2026年4月16日 03:00*

（前一天的梦境...）
```

#### 8. 新增命令：`/dream`

```typescript
// 手动触发梦境生成
// 不用等到凌晨 3 点，随时可以执行
// 读取当天日记，立即生成一篇梦境日记
```

#### 9. 新增命令：`/memory`

```typescript
// 查看当前长期记忆的摘要
// 返回 MEMORY.md 的前 N 行
```

---

### 第二期：智能记忆追踪（第一期稳定后再做）

- 短期记忆追踪 JSON 文件（记录哪些信息被反复提及）
- 自动晋升机制（参考 OpenClaw 的六维度评分）
- 对话结束时自动提取重要信息写入 memory/YYYY-MM-DD.md

### 第三期：语义搜索（更远的未来）

- 用 OpenAI embedding 对记忆做向量化
- SQLite 存储向量索引
- 对话中自动搜索相关记忆

---

## 四、文件变更清单

| 操作 | 文件 | 说明 |
|------|------|------|
| 新增 | `src/scheduler.ts` | 定时任务调度器 |
| 新增 | `src/dreaming.ts` | 梦境日记生成 |
| 新增 | `src/memory.ts` | 记忆读写工具函数 |
| 修改 | `src/config.ts` | 新增 DREAMING_* 和 MEMORY_* 配置项 |
| 修改 | `src/index.ts` | 启动调度器 |
| 修改 | `src/session.ts` | 系统提示词注入 MEMORY.md |
| 修改 | `src/handlers/commands.ts` | 新增 /dream 和 /memory 命令 |
| 修改 | `.env` | 新增环境变量 |
| 新增 | Obsidian Vault/`DREAMS.md` | 梦境日记文件 |
| 新增 | Obsidian Vault/`MEMORY.md` | 长期记忆文件 |

---

## 五、技术细节

### Claude 调用方式（梦境生成）

梦境生成需要单独调用 Claude，不能用主对话的 session。方案：

```typescript
// 用 Agent SDK 的 query() 创建一个临时 session
const dreamQuery = query({
  prompt: buildDreamPrompt(snippets),  // 日记片段 + 梦境 prompt
  options: {
    model: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL || "sonnet",
    cwd: WORKING_DIR,
    systemPrompt: DREAM_SYSTEM_PROMPT,  // 诗意写作的指令
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    maxThinkingTokens: 0,
  },
});

// 收集完整响应
let narrative = "";
for await (const event of dreamQuery) {
  if (event.type === "assistant") {
    for (const block of event.message.content) {
      if (block.type === "text") narrative += block.text;
    }
  }
}

// 写入 DREAMS.md
await appendDreamEntry(narrative);
```

### 记忆注入方式

```typescript
// 在 session.ts 的 sendMessageStreaming 中
const memoryContent = await readMemory();  // 读 MEMORY.md
const systemPrompt = SAFETY_PROMPT + (memoryContent
  ? `\n\n<long-term-memory>\n${memoryContent}\n</long-term-memory>`
  : "");
```

### 定时检查逻辑

```typescript
// scheduler.ts
let lastDreamDate = "";

setInterval(() => {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const hour = now.getHours();
  const minute = now.getMinutes();

  if (
    hour === DREAMING_HOUR &&
    minute === DREAMING_MINUTE &&
    today !== lastDreamDate
  ) {
    lastDreamDate = today;
    runDreaming();  // 异步执行，不阻塞
  }
}, 60_000);  // 每分钟检查一次
```

---

## 六、注意事项

1. **梦境生成是 best-effort**——失败了不影响主 bot 运行
2. **MEMORY.md 注入有 token 成本**——控制在 2000 字以内
3. **梦境生成会消耗 API 额度**——每天一次，大约消耗 1-2k tokens
4. **定时任务需要 bot 进程一直运行**——你的 LaunchAgent 已经保证了这一点
5. **先手动创建 MEMORY.md**——第一版先手动写入核心信息，后续再做自动提炼

---

## 七、实施顺序

1. ✅ 方案确认（你在这一步）
2. 新增 `src/memory.ts`（记忆读写工具）
3. 新增 `src/dreaming.ts`（梦境生成）
4. 新增 `src/scheduler.ts`（定时调度）
5. 修改 `src/config.ts`（新增配置）
6. 修改 `src/session.ts`（注入记忆）
7. 修改 `src/index.ts`（启动调度）
8. 新增 `/dream` 和 `/memory` 命令
9. 创建 MEMORY.md 和 DREAMS.md
10. 测试：手动 `/dream` 验证梦境生成
11. 测试：等凌晨 3 点验证自动执行
