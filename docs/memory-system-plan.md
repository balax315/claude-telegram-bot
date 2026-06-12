# 记忆系统实现方案

> 参考 OpenClaw 记忆架构，为 claude-telegram-bot 设计完整的记忆系统。
> 只做记忆，不含梦境（Dreaming 后期单独做）。

---

## 一、问题：为什么需要记忆系统

### 现状
- 每次 `/new` 开新会话，Claude 完全不知道之前聊过什么
- `/resume` 可以恢复对话，但只是继续同一个 session，不是真正的"记忆"
- 重要信息散落在 Obsidian 日记里，Claude 不会主动去搜
- CLAUDE.md 里写了"关于我"的基本信息，但静态、不会更新

### 目标
- Claude 能**自动记住**跨会话的重要信息（偏好、决策、待办、近期事件）
- 记忆随时间**自动积累和沉淀**，重要的留下，琐碎的淡忘
- 对话中 Claude 能**主动搜索**相关记忆，而不是靠用户提醒

---

## 二、OpenClaw 记忆架构概览（我们参考的对象）

OpenClaw 用三层架构：

```
┌─────────────────────────────────────────────────┐
│  长期记忆 MEMORY.md                               │
│  ─ 经过验证的重要事实、偏好、决策                     │
│  ─ 自动从短期记忆晋升，或手动编辑                     │
├─────────────────────────────────────────────────┤
│  短期记忆 memory/YYYY-MM-DD.md                    │
│  ─ 每日记忆文件，对话中提取的重要内容                  │
│  ─ 对话快满时自动 flush 写入                        │
├─────────────────────────────────────────────────┤
│  记忆索引 SQLite (embedding + FTS5)               │
│  ─ 对所有记忆文件做向量化 + 全文索引                   │
│  ─ 支持语义搜索（memory_search 工具）                │
└─────────────────────────────────────────────────┘
```

关键流程：
1. **对话中**：系统提示词指示 Claude "回答前先搜记忆"
2. **搜索时**：后台记录哪些记忆被召回（频率、分数、多样性）
3. **对话快满时**：自动 flush，让 Claude 把重要内容存到 `memory/今天.md`
4. **定时（凌晨）**：评分短期记忆，够格的晋升到 MEMORY.md

---

## 三、我们的实现方案（分三期）

### 整体架构

```
┌──────────────────────────────────────────────────────┐
│                    用户发消息                          │
│                        ↓                              │
│  ┌─────────────────────────────────────────────┐     │
│  │ 系统提示词注入                                 │     │
│  │ ─ MEMORY.md 内容（长期记忆）                    │     │
│  │ ─ 指令："回答前用 memory_search 搜相关记忆"      │     │
│  └─────────────────────────────────────────────┘     │
│                        ↓                              │
│  ┌─────────────────────────────────────────────┐     │
│  │ Claude 处理消息                                │     │
│  │ ─ 自动调用 memory_search 搜索记忆               │     │
│  │ ─ 调用 memory_get 读取具体内容                   │     │
│  │ ─ 回答用户问题                                  │     │
│  └─────────────────────────────────────────────┘     │
│                        ↓                              │
│  ┌─────────────────────────────────────────────┐     │
│  │ 后台异步                                       │     │
│  │ ─ 记录召回信号到 short-term-recall.json          │     │
│  │ ─ 对话快满时 flush 到 memory/YYYY-MM-DD.md      │     │
│  └─────────────────────────────────────────────┘     │
│                                                       │
│  ┌─────────────────────────────────────────────┐     │
│  │ 定时任务（每天凌晨）                             │     │
│  │ ─ 评分短期记忆                                  │     │
│  │ ─ 够格的晋升到 MEMORY.md                        │     │
│  └─────────────────────────────────────────────┘     │
└──────────────────────────────────────────────────────┘
```

---

## 第一期：基础记忆（让 Claude "记得"你）

> 目标：每次新对话，Claude 自动带着你的记忆开始，并能搜索历史。

### 1.1 MEMORY.md — 长期记忆文件

**位置**：`{WORKING_DIR}/MEMORY.md`（Obsidian Vault 根目录）

**格式**：
```markdown
# Long-Term Memory

## 关于我
- 刘云松，27岁，武汉，小米后端开发工程师（14级）
- 技术方向：RAG / 大模型后端
- 火箭发动机型人格：要么不做，做就猛，0和1模式
- 独居时状态差，有人在场时好，需要连接不是依赖

## 近期重要事项
- 2026-04-09: 知乎 offer 通过，武汉 base，薪资谈判中（要求28k）
- 2026-04-17: 状态持续低落，建议去武汉市精神卫生中心看看

## 偏好和习惯
- 语言偏好：中文为主，技术内容可以英文
- 喜欢做计划（虽然执行不到10%，但做计划让他有希望感）
- 不想对朋友暴露负面情绪

## 工作
- 对当前工作不满意，想跳槽
- 工作中容易粗心，上线后不看日志是主要问题
- 领导反馈：做事留尾巴，不彻底

## 感情
- 有女朋友，异地
- 很依赖女朋友的陪伴
```

**第一版先手动创建**，后续第二期做自动晋升。

### 1.2 记忆注入到系统提示词

**修改文件**：`src/session.ts`

**方式**：在每次新会话（`isNewSession`）时，读取 MEMORY.md 并注入到 systemPrompt：

```typescript
// 读取 MEMORY.md
const memoryContent = await readMemoryFile();

// 构建系统提示词
const systemPrompt = [
  SAFETY_PROMPT,
  "",
  "## Long-Term Memory",
  "",
  "以下是用户的长期记忆，包含重要事实、偏好和近期事件。",
  "回答问题时参考这些记忆，但不要主动提及"我从记忆中看到"这种话，",
  "就像你自然地记得这些事情一样。",
  "",
  "<memory>",
  memoryContent || "(暂无长期记忆)",
  "</memory>",
].join("\n");
```

**限制**：MEMORY.md 内容截断到 **3000 字**以内（约 1500 tokens），避免浪费 context。

### 1.3 memory/ 目录 — 每日记忆文件

**位置**：`{WORKING_DIR}/memory/YYYY-MM-DD.md`

**作用**：存放当天对话中提取的重要信息，作为短期记忆。

**写入时机**：
- Claude 在对话中觉得某些信息值得记住时，主动写入
- 通过系统提示词指引（见 1.4）

**格式**（由 Claude 自由书写，大致如下）：
```markdown
# 2026-04-17

- 用户今天状态很差，反复表达"不知道怎么活"
- 知乎 HR 一天没回消息，用户很焦虑
- 用户反复问币圈赚钱的问题，实际是在用"想赚钱"来止痛
- 用户表达了对 OpenClaw 记忆系统的兴趣，想给 telegram bot 加记忆功能
```

### 1.4 系统提示词中的记忆指引

**修改文件**：`src/session.ts` 或 `src/config.ts`

在系统提示词中增加记忆相关指引：

```typescript
const MEMORY_GUIDANCE = `
## Memory System

你有一个记忆系统，帮助你记住跨会话的重要信息。

### 长期记忆
上面 <memory> 标签里的内容是用户的长期记忆，参考它来回答问题。

### 记录新记忆
当对话中出现以下类型的重要信息时，把它写入 memory/YYYY-MM-DD.md（今天的日期）：
- 用户做了重要决策（接受/拒绝 offer、买了什么、改变了什么计划）
- 用户提到新的偏好或习惯
- 重要的事件和截止日期
- 情绪状态的重大变化
- 用户明确说"记一下"的任何内容

写入规则：
- 用 memory/ 目录（不是 📅 日记/ 目录）
- 如果文件已存在，追加到末尾，不要覆盖
- 每条记忆一行，以 "- " 开头
- 简洁客观，不要写你的分析，只记事实
- 不要记录闲聊和无关紧要的内容
`;
```

### 1.5 新增 `/memory` 命令

**功能**：
- `/memory` — 显示 MEMORY.md 摘要（前 50 行）
- `/memory search <关键词>` — 在 memory/ 目录中搜索（用 Grep 工具）
- `/memory save` — 手动触发：让 Claude 回顾当前对话，提取重要信息存入 memory/

### 1.6 文件变更清单（第一期）

| 操作 | 文件 | 说明 |
|------|------|------|
| 新增 | `src/memory.ts` | 记忆文件读写工具函数 |
| 修改 | `src/config.ts` | 新增 MEMORY_* 配置项 |
| 修改 | `src/session.ts` | 系统提示词注入 MEMORY.md + 记忆指引 |
| 修改 | `src/handlers/commands.ts` | 新增 /memory 命令 |
| 修改 | `src/index.ts` | 注册 /memory 命令 handler |
| 新增 | `{Vault}/MEMORY.md` | 长期记忆文件（手动创建） |
| 新增 | `{Vault}/memory/` | 每日记忆目录 |

### 1.7 `src/memory.ts` 详细设计

```typescript
/**
 * memory.ts — 记忆系统工具函数
 */

import { readFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { WORKING_DIR } from "./config";

const MEMORY_FILE = join(WORKING_DIR, "MEMORY.md");
const MEMORY_DIR = join(WORKING_DIR, "memory");
const MAX_MEMORY_CHARS = 3000;  // 注入到系统提示词的最大长度

/**
 * 读取长期记忆文件（MEMORY.md）
 * 用于注入到系统提示词
 */
export async function readMemoryFile(): Promise<string | null> {
  try {
    const file = Bun.file(MEMORY_FILE);
    if (!(await file.exists())) return null;
    const content = await file.text();
    // 截断到最大长度
    if (content.length > MAX_MEMORY_CHARS) {
      return content.slice(0, MAX_MEMORY_CHARS) + "\n\n...(记忆已截断)";
    }
    return content;
  } catch {
    return null;
  }
}

/**
 * 获取今天的记忆文件路径
 */
export function getTodayMemoryPath(): string {
  const today = new Date().toISOString().slice(0, 10);
  return join(MEMORY_DIR, `${today}.md`);
}

/**
 * 确保 memory/ 目录存在
 */
export function ensureMemoryDir(): void {
  if (!existsSync(MEMORY_DIR)) {
    mkdirSync(MEMORY_DIR, { recursive: true });
  }
}

/**
 * 读取最近 N 天的记忆文件
 */
export async function readRecentMemories(days: number = 7): Promise<string[]> {
  const results: string[] = [];
  const now = new Date();

  for (let i = 0; i < days; i++) {
    const date = new Date(now);
    date.setDate(date.getDate() - i);
    const dateStr = date.toISOString().slice(0, 10);
    const filePath = join(MEMORY_DIR, `${dateStr}.md`);

    try {
      const file = Bun.file(filePath);
      if (await file.exists()) {
        results.push(await file.text());
      }
    } catch {
      continue;
    }
  }

  return results;
}

/**
 * 获取 MEMORY.md 的摘要（用于 /memory 命令展示）
 */
export async function getMemorySummary(maxLines: number = 50): Promise<string> {
  const content = await readMemoryFile();
  if (!content) return "暂无长期记忆。MEMORY.md 文件不存在。";

  const lines = content.split("\n").slice(0, maxLines);
  return lines.join("\n");
}
```

### 1.8 `src/config.ts` 新增配置

```typescript
// ============== Memory System ==============

export const MEMORY_ENABLED =
  (process.env.MEMORY_ENABLED || "true").toLowerCase() === "true";
export const MEMORY_MAX_INJECTION_CHARS = parseInt(
  process.env.MEMORY_MAX_INJECTION_CHARS || "3000", 10
);
```

### 1.9 `src/session.ts` 修改要点

在 `sendMessageStreaming` 方法中，构建 `systemPrompt` 时注入记忆：

```typescript
// 构建系统提示词
let systemPrompt = SAFETY_PROMPT;

if (MEMORY_ENABLED && isNewSession) {
  const memoryContent = await readMemoryFile();
  systemPrompt += "\n\n" + MEMORY_GUIDANCE;
  if (memoryContent) {
    systemPrompt += "\n\n<memory>\n" + memoryContent + "\n</memory>";
  }
}
```

---

## 第二期：智能记忆追踪与自动晋升

> 目标：自动追踪哪些记忆重要，定时把够格的短期记忆晋升到 MEMORY.md。

### 2.1 短期记忆追踪 — `memory/.recall/recall-store.json`

参考 OpenClaw 的 `short-term-recall.json`，追踪每条记忆的使用情况：

```typescript
type RecallEntry = {
  key: string;              // "memory/2026-04-17.md:5:8"
  path: string;             // 来源文件
  startLine: number;
  endLine: number;
  snippet: string;          // 记忆内容摘要
  recallCount: number;      // 被召回次数
  totalScore: number;       // 累计相关性分数
  firstRecalledAt: string;  // 首次召回时间
  lastRecalledAt: string;   // 最近召回时间
  queryHashes: string[];    // 不同查询的 hash（去重，最多 32 个）
  recallDays: string[];     // 在哪些天被召回过（最多 16 天）
  conceptTags: string[];    // 概念标签
  promotedAt?: string;      // 晋升时间（已晋升则有值）
};
```

**追踪时机**：每次 Claude 使用 Read/Grep 等工具访问 memory/ 目录下的文件时，后台异步记录。

### 2.2 自动晋升 — 评分公式

参考 OpenClaw 的六维度评分（权重完全一致）：

| 维度 | 权重 | 计算方式 |
|------|------|----------|
| 相关性 (relevance) | 0.30 | `totalScore / signalCount`（平均搜索分数） |
| 频率 (frequency) | 0.24 | `log(1 + signalCount) / log(1 + 10)`（对数缩放） |
| 多样性 (diversity) | 0.15 | `max(uniqueQueries, recallDays) / 5` |
| 新鲜度 (recency) | 0.15 | `exp(-ln2 / 14 * ageDays)`（14天半衰期） |
| 巩固度 (consolidation) | 0.10 | 跨天召回的间隔和跨度 |
| 概念丰富度 (conceptual) | 0.06 | `conceptTags.length / 6` |

**晋升门槛**（与 OpenClaw 一致）：
- 总分 ≥ **0.75**
- 被召回 ≥ **3 次**
- 不同场景 ≥ **2 次**

三个条件同时满足才晋升。

### 2.3 定时晋升任务

**新增文件**：`src/scheduler.ts`

```typescript
// 每天凌晨 3:00 执行一次晋升评估
// 1. 读取 recall-store.json
// 2. 对每条记忆打分
// 3. 达标的追加到 MEMORY.md
// 4. 标记为已晋升

// 晋升写入 MEMORY.md 的格式（参考 OpenClaw）：
// ## Promoted From Short-Term Memory (2026-04-17)
//
// <!-- memory-promotion:memory/2026-04-10.md:5:8:abc123 -->
// - 知乎 offer 通过，武汉 base，期望 28k [score=0.823 recalls=5 source=memory/2026-04-10.md:5-8]
```

### 2.4 Memory Flush（对话快满时自动保存）

参考 OpenClaw 的 flush 机制。当对话 token 接近上限时，注入一条特殊消息：

```
Pre-compaction memory flush.
Store durable memories only in memory/YYYY-MM-DD.md (create memory/ if needed).
MEMORY.md is read-only during this flush; never overwrite it.
If memory/YYYY-MM-DD.md already exists, APPEND new content only.
If nothing to store, reply with __SILENT__.
```

**触发条件**：
- Agent SDK 目前没有暴露 token count，可能需要用近似方式判断（如消息轮次超过 N 轮）
- 或者：每 20 轮对话自动执行一次 flush

### 2.5 文件变更清单（第二期）

| 操作 | 文件 | 说明 |
|------|------|------|
| 新增 | `src/scheduler.ts` | 定时任务（晋升评估） |
| 新增 | `src/promotion.ts` | 晋升评分和执行逻辑 |
| 修改 | `src/memory.ts` | 新增 recall 追踪、flush 函数 |
| 修改 | `src/session.ts` | 拦截 memory/ 文件访问，记录 recall；添加 flush 逻辑 |
| 修改 | `src/config.ts` | 新增 PROMOTION_* 配置项 |
| 修改 | `src/index.ts` | 启动 scheduler |
| 新增 | `{Vault}/memory/.recall/recall-store.json` | 召回追踪数据 |

---

## 第三期：语义搜索

> 目标：Claude 对话中可以用自然语言搜索所有历史记忆。

### 3.1 搜索索引 — SQLite + Embedding

参考 OpenClaw 的 builtin backend：

```
┌──────────────────────────────────┐
│  SQLite 数据库                    │
│  ─ files 表：已索引的文件          │
│  ─ chunks 表：文本块 + embedding  │
│  ─ fts 表：FTS5 全文搜索          │
└──────────────────────────────────┘
```

**索引范围**：
- `MEMORY.md`
- `memory/*.md`（每日记忆文件）
- `📅 日记/*.md`（可选，Obsidian 日记）

**Embedding 方案**：
- 首选：OpenAI `text-embedding-3-small`（你已经有 OPENAI_API_KEY）
- 备选：本地模型（如 OpenClaw 用的 embeddinggemma-300m）

### 3.2 混合搜索（Hybrid Search）

参考 OpenClaw：

```
最终分数 = 0.7 × 向量相似度 + 0.3 × BM25 关键词分数
```

- 向量搜索：语义理解，能搜到"意思相近"的内容
- BM25 搜索：精确匹配关键词，适合搜名字、日期等

### 3.3 memory_search / memory_get 工具

给 Claude 提供两个搜索工具（通过系统提示词引导使用，或通过 MCP 暴露）：

**memory_search**：
- 输入：查询文本、最大结果数
- 输出：匹配的记忆片段列表（路径、行号、分数、内容摘要）
- 系统提示词指引："回答关于过去的事情之前，先 memory_search"

**memory_get**：
- 输入：文件路径、起始行、行数
- 输出：文件内容片段
- 用途：search 之后拉取完整上下文

### 3.4 索引更新

- **实时增量**：memory/ 文件写入后，异步更新索引
- **全量重建**：`/memory reindex` 命令手动触发
- **定时**：每天凌晨随晋升任务一起跑

### 3.5 文件变更清单（第三期）

| 操作 | 文件 | 说明 |
|------|------|------|
| 新增 | `src/memory-index.ts` | SQLite 索引管理（建表、增删改查） |
| 新增 | `src/memory-search.ts` | 混合搜索实现（向量 + BM25） |
| 新增 | `src/memory-embedding.ts` | Embedding 调用（OpenAI / 本地） |
| 修改 | `src/memory.ts` | 写入记忆后触发索引更新 |
| 修改 | `src/session.ts` | 系统提示词增加搜索指引 |
| 新增 | `{data}/memory-index.sqlite` | SQLite 索引文件 |
| 修改 | `package.json` | 新增 better-sqlite3 依赖 |

---

## 四、三期对比总结

| 能力 | 第一期 | 第二期 | 第三期 |
|------|--------|--------|--------|
| MEMORY.md 长期记忆 | ✅ 手动维护 | ✅ 自动晋升 | ✅ 自动晋升 |
| memory/ 每日记忆 | ✅ Claude 主动写入 | ✅ + flush 自动保存 | ✅ + 自动索引 |
| 记忆注入到对话 | ✅ 注入 MEMORY.md | ✅ 同上 | ✅ 同上 |
| 记忆搜索 | ❌ 靠 Claude 用 Grep | ❌ 同上 | ✅ 语义搜索 |
| 召回追踪 | ❌ | ✅ 记录使用频率 | ✅ 记录使用频率 |
| 自动晋升 | ❌ | ✅ 六维度评分 | ✅ 六维度评分 |
| 定时任务 | ❌ | ✅ 每天凌晨 | ✅ 每天凌晨 |
| Embedding 向量搜索 | ❌ | ❌ | ✅ OpenAI embedding |
| 工作量 | **小**（1-2天） | **中**（3-5天） | **大**（5-7天） |

---

## 五、第一期实施步骤（详细）

### Step 1: 创建 `src/memory.ts`
- readMemoryFile()、getTodayMemoryPath()、ensureMemoryDir()
- readRecentMemories()、getMemorySummary()

### Step 2: 修改 `src/config.ts`
- 新增 MEMORY_ENABLED、MEMORY_MAX_INJECTION_CHARS

### Step 3: 修改 `src/session.ts`
- 新会话时读取 MEMORY.md 注入到 systemPrompt
- 添加 MEMORY_GUIDANCE 记忆指引

### Step 4: 新增 /memory 命令
- 修改 `src/handlers/commands.ts`
- 修改 `src/index.ts` 注册命令

### Step 5: 创建 MEMORY.md
- 手动创建初始版本，包含核心个人信息

### Step 6: 创建 memory/ 目录
- ensureMemoryDir() 在启动时自动创建

### Step 7: 测试
- `/new` 开新会话，验证 Claude 是否"记得"你
- 让 Claude 写入 memory/ 文件，验证格式
- `/memory` 命令验证展示

---

## 六、配置项汇总

### .env 新增

```bash
# ============== Memory System ==============
MEMORY_ENABLED=true                    # 是否启用记忆系统
MEMORY_MAX_INJECTION_CHARS=3000        # 注入系统提示词的最大字符数

# 第二期才需要的配置（先占位）
# PROMOTION_ENABLED=false              # 是否启用自动晋升
# PROMOTION_HOUR=3                     # 晋升任务执行小时
# PROMOTION_MIN_SCORE=0.75            # 晋升最低分数
# PROMOTION_MIN_RECALLS=3             # 晋升最低召回次数
# PROMOTION_MIN_QUERIES=2             # 晋升最低不同场景数
```

---

## 七、与现有 CLAUDE.md 的关系

CLAUDE.md 不变，继续作为项目级指令。MEMORY.md 是新增的记忆层：

| 文件 | 作用 | 谁写 | 谁读 |
|------|------|------|------|
| `CLAUDE.md` | 行为规则和目录索引 | 你手动维护 | Claude（通过 settingSources） |
| `MEMORY.md` | 长期记忆（事实和偏好） | 第一期手动，第二期自动 | Claude（通过 systemPrompt 注入） |
| `memory/YYYY-MM-DD.md` | 每日短期记忆 | Claude 在对话中写入 | Claude（搜索时读取） |
| `📅 日记/YYYY-MM-DD.md` | 日记（用户记录） | 你或 Claude | Claude（按需读取） |

关系：**CLAUDE.md 告诉 Claude 怎么做事，MEMORY.md 告诉 Claude 你是谁、最近发生了什么。**

---

## 八、风险和注意事项

1. **Token 成本**：MEMORY.md 注入会增加每次对话的 input tokens（约 1000-1500 tokens），但换来的记忆能力值得
2. **MEMORY.md 膨胀**：定期清理过时的记忆，保持文件精简。第二期的自动晋升会加剧这个问题，需要配合清理机制
3. **memory/ 目录与日记目录的区别**：memory/ 是给记忆系统用的机器友好格式，日记是给你看的人类友好格式，不要混淆
4. **隐私**：memory/ 文件在 Obsidian Vault 里，会被 Obsidian 同步。如果有敏感信息需注意
5. **第一期的局限**：Claude 不会主动搜索 memory/ 文件（没有 memory_search 工具），只能通过 Grep/Read 等内置工具手动搜。真正的自动搜索要等第三期
