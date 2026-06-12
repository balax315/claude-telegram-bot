/**
 * Callback query handler for Claude Telegram Bot.
 *
 * Handles inline keyboard button presses (ask_user MCP integration).
 */

import type { Context } from "grammy";
import type { InlineKeyboardButton } from "grammy/types";
import { unlinkSync } from "fs";
import { session } from "../session";
import { ALLOWED_USERS, INSTANCE_TMP } from "../config";
import { isAuthorized } from "../security";
import { auditLog, startTypingIndicator } from "../utils";
import { StreamingState, createStatusCallback } from "./streaming";
import type { SavedSession } from "../types";

/**
 * Pending rename state: when a user taps the "✏️ 重命名" button we stash
 * the target session here, and consume the next text message from that user
 * as the new title. Expires after RENAME_TTL_MS so a forgotten flow doesn't
 * silently swallow an unrelated message.
 */
export interface PendingRename {
  sessionId: string;
  expireAt: number;
  promptChatId: number;
  promptMessageId: number;
  listChatId: number;
  listMessageId: number;
}
export const pendingRenames = new Map<number, PendingRename>();
export const RENAME_TTL_MS = 5 * 60 * 1000;

/**
 * Build the inline keyboard for the /resume session list.
 * Each session gets two rows:
 *   Row 1: [resume button]
 *   Row 2: [pin toggle] [rename]
 */
export function buildSessionListKeyboard(
  sessions: SavedSession[]
): InlineKeyboardButton[][] {
  return sessions.flatMap((s) => {
    const date = new Date(s.saved_at);
    const dateStr = date.toLocaleDateString("zh-CN", {
      day: "2-digit",
      month: "2-digit",
    });
    const timeStr = date.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });

    // Iterate by code point to avoid splitting surrogate pairs (emoji) —
    // invalid UTF-8 makes Telegram reject the whole keyboard.
    const pinIcon = s.pinned ? "📌 " : "";
    const titleChars = [...s.title];
    const titlePreview =
      titleChars.length > 35
        ? titleChars.slice(0, 32).join("") + "..."
        : s.title;

    const resumeBtn: InlineKeyboardButton = {
      text: `📅 ${dateStr} ${timeStr} - ${pinIcon}"${titlePreview}"`,
      callback_data: `resume:${s.session_id}`,
    };

    const pinBtn: InlineKeyboardButton = {
      text: s.pinned ? "📌 取消置顶" : "📌 置顶",
      callback_data: `pin:${s.session_id}`,
    };

    const renameBtn: InlineKeyboardButton = {
      text: "✏️ 重命名",
      callback_data: `rename:${s.session_id}`,
    };

    return [[resumeBtn], [pinBtn, renameBtn]];
  });
}

/**
 * Handle callback queries from inline keyboards.
 */
export async function handleCallback(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  const username = ctx.from?.username || "unknown";
  const chatId = ctx.chat?.id;
  const callbackData = ctx.callbackQuery?.data;

  if (!userId || !chatId || !callbackData) {
    await ctx.answerCallbackQuery();
    return;
  }

  // 1. Authorization check
  if (!isAuthorized(userId, ALLOWED_USERS)) {
    await ctx.answerCallbackQuery({ text: "Unauthorized" });
    return;
  }

  // 2. Handle noop callbacks (duration button tap)
  if (callbackData === "noop") {
    await ctx.answerCallbackQuery();
    return;
  }

  // 3. Handle resume callbacks: resume:{session_id}
  if (callbackData.startsWith("resume:")) {
    await handleResumeCallback(ctx, callbackData);
    return;
  }

  // 3b. Handle pin/unpin callbacks: pin:{session_id}
  if (callbackData.startsWith("pin:")) {
    await handlePinCallback(ctx, callbackData);
    return;
  }

  // 3c. Handle rename request: rename:{session_id}
  if (callbackData.startsWith("rename:")) {
    await handleRenameCallback(ctx, callbackData);
    return;
  }

  // 3d. Handle rename cancel: rename_cancel
  if (callbackData === "rename_cancel") {
    await handleRenameCancelCallback(ctx);
    return;
  }

  // 3. Parse callback data: askuser:{request_id}:{option_index}
  if (!callbackData.startsWith("askuser:")) {
    await ctx.answerCallbackQuery();
    return;
  }

  const parts = callbackData.split(":");
  if (parts.length !== 3) {
    await ctx.answerCallbackQuery({ text: "Invalid callback data" });
    return;
  }

  const requestId = parts[1]!;
  const optionIndex = parseInt(parts[2]!, 10);

  // 3. Load request file
  const requestFile = `${INSTANCE_TMP}/ask-user-${requestId}.json`;
  let requestData: {
    question: string;
    options: string[];
    status: string;
  };

  try {
    const file = Bun.file(requestFile);
    const text = await file.text();
    requestData = JSON.parse(text);
  } catch (error) {
    console.error(`Failed to load ask-user request ${requestId}:`, error);
    await ctx.answerCallbackQuery({ text: "Request expired or invalid" });
    return;
  }

  // 4. Get selected option
  if (optionIndex < 0 || optionIndex >= requestData.options.length) {
    await ctx.answerCallbackQuery({ text: "Invalid option" });
    return;
  }

  const selectedOption = requestData.options[optionIndex]!;

  // 5. Update the message to show selection
  try {
    await ctx.editMessageText(`✓ ${selectedOption}`);
  } catch (error) {
    console.debug("Failed to edit callback message:", error);
  }

  // 6. Answer the callback
  await ctx.answerCallbackQuery({
    text: `Selected: ${selectedOption.slice(0, 50)}`,
  });

  // 7. Delete request file
  try {
    unlinkSync(requestFile);
  } catch (error) {
    console.debug("Failed to delete request file:", error);
  }

  // 8. Send the choice to Claude as a message
  const message = selectedOption;

  // Interrupt any running query - button responses are always immediate
  if (session.isRunning) {
    console.log("Interrupting current query for button response");
    await session.stop();
    // Small delay to ensure clean interruption
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // Start typing
  const typing = startTypingIndicator(ctx);

  // Create streaming state
  const state = new StreamingState();
  const statusCallback = createStatusCallback(ctx, state);

  try {
    const response = await session.sendMessageStreaming(
      message,
      username,
      userId,
      statusCallback,
      chatId,
      ctx
    );

    await auditLog(userId, username, "CALLBACK", message, response);
  } catch (error) {
    console.error("Error processing callback:", error);

    for (const toolMsg of state.toolMessages) {
      try {
        await ctx.api.deleteMessage(toolMsg.chat.id, toolMsg.message_id);
      } catch (error) {
        console.debug("Failed to delete tool message:", error);
      }
    }

    if (String(error).includes("abort") || String(error).includes("cancel")) {
      // Only show "Query stopped" if it was an explicit stop, not an interrupt from a new message
      const wasInterrupt = session.consumeInterruptFlag();
      if (!wasInterrupt) {
        await ctx.reply("🛑 Query stopped.");
      }
    } else {
      await ctx.reply(`❌ Error: ${String(error).slice(0, 200)}`);
    }
  } finally {
    typing.stop();
  }
}

/**
 * Handle pin/unpin session callback (pin:{session_id}).
 */
async function handlePinCallback(
  ctx: Context,
  callbackData: string
): Promise<void> {
  const sessionId = callbackData.replace("pin:", "");

  if (!sessionId) {
    await ctx.answerCallbackQuery({ text: "无效的会话 ID" });
    return;
  }

  const [success, pinned, title] = session.pinSession(sessionId);

  if (!success) {
    await ctx.answerCallbackQuery({ text: "会话未找到", show_alert: true });
    return;
  }

  await ctx.answerCallbackQuery({
    text: pinned ? `📌 已置顶: "${title}"` : `📋 已取消置顶: "${title}"`,
  });

  // Refresh the session list by rebuilding the inline keyboard
  try {
    await ctx.editMessageReplyMarkup({
      reply_markup: {
        inline_keyboard: buildSessionListKeyboard(session.getSessionList()),
      },
    });
  } catch (error) {
    console.debug("Failed to update pin button:", error);
  }
}

/**
 * Handle rename request from /resume list button (rename:{session_id}).
 * Stores pending state and asks the user to send the new title as a text message.
 */
async function handleRenameCallback(
  ctx: Context,
  callbackData: string
): Promise<void> {
  const userId = ctx.from?.id;
  const chatId = ctx.chat?.id;
  const listMessageId = ctx.callbackQuery?.message?.message_id;
  const sessionId = callbackData.replace("rename:", "");

  if (!sessionId || !userId || !chatId || !listMessageId) {
    await ctx.answerCallbackQuery({ text: "无效的会话 ID" });
    return;
  }

  // Verify the session still exists before prompting.
  const target = session.getSessionList().find((s) => s.session_id === sessionId);
  if (!target) {
    await ctx.answerCallbackQuery({ text: "会话未找到", show_alert: true });
    return;
  }

  await ctx.answerCallbackQuery();

  const prompt = await ctx.reply(
    `✏️ 正在重命名会话：\n"${target.title}"\n\n请发送新的标题（最多 60 字符），或点击下方取消。`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "❌ 取消", callback_data: "rename_cancel" }],
        ],
      },
    }
  );

  pendingRenames.set(userId, {
    sessionId,
    expireAt: Date.now() + RENAME_TTL_MS,
    promptChatId: chatId,
    promptMessageId: prompt.message_id,
    listChatId: chatId,
    listMessageId,
  });
}

/**
 * Handle cancellation of a pending rename (rename_cancel callback).
 */
async function handleRenameCancelCallback(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) {
    await ctx.answerCallbackQuery();
    return;
  }

  const pending = pendingRenames.get(userId);
  pendingRenames.delete(userId);

  await ctx.answerCallbackQuery({ text: "已取消" });

  try {
    await ctx.editMessageText("❌ 已取消重命名。");
  } catch (error) {
    console.debug("Failed to edit cancel message:", error);
  }

  // Nothing more to do if there was no active pending rename.
  void pending;
}

/**
 * Handle resume session callback (resume:{session_id}).
 */
async function handleResumeCallback(
  ctx: Context,
  callbackData: string
): Promise<void> {
  const userId = ctx.from?.id;
  const username = ctx.from?.username || "unknown";
  const chatId = ctx.chat?.id;
  const sessionId = callbackData.replace("resume:", "");

  if (!sessionId || !userId || !chatId) {
    await ctx.answerCallbackQuery({ text: "无效的会话 ID" });
    return;
  }

  // Check if session is already active
  if (session.isActive) {
    await ctx.answerCallbackQuery({ text: "会话正在进行中" });
    return;
  }

  // Resume the selected session
  const [success, message] = session.resumeSession(sessionId);

  if (!success) {
    await ctx.answerCallbackQuery({ text: message, show_alert: true });
    return;
  }

  // Update the original message to show selection
  try {
    await ctx.editMessageText(`✅ ${message}`);
  } catch (error) {
    console.debug("Failed to edit resume message:", error);
  }
  await ctx.answerCallbackQuery({ text: "会话已恢复!" });

  // Send a hidden recap prompt to Claude
  const recapPrompt =
    "Please write a very concise recap of where we are in this conversation, to refresh my memory. Max 2-3 sentences.";

  const typing = startTypingIndicator(ctx);
  const state = new StreamingState();
  const statusCallback = createStatusCallback(ctx, state);

  try {
    await session.sendMessageStreaming(
      recapPrompt,
      username,
      userId,
      statusCallback,
      chatId,
      ctx
    );
  } catch (error) {
    console.error("Error getting recap:", error);
    // Don't show error to user - session is still resumed, recap just failed
  } finally {
    typing.stop();
  }
}
