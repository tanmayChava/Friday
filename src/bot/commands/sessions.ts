import type { Context } from "grammy";
import { InlineKeyboard } from "grammy";
import { listRecentSessions } from "../../services/session.service.js";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleSessions(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  const { USER_TIMEZONE } = env();

  try {
    const sessions = await listRecentSessions(chatId, 6);

    if (sessions.length === 0) {
      await replyHtmlSafe(
        ctx,
        "💬 <b>No conversation sessions found yet.</b>\nStart chatting or ask me anything to begin a new thread, Boss!"
      );
      return;
    }

    await replyHtmlSafe(
      ctx,
      `🧵 <b>Your Conversation Sessions (${sessions.length})</b>\n<i>Select an archived thread to switch into, or view its transcript:</i>`
    );

    for (const session of sessions) {
      const statusBadge = session.isActive ? "🟢 <b>[Active]</b>" : "⚪ <i>[Archived]</i>";
      const title = escapeHtml(session.title ?? "Untitled Session");
      const msgCount = session.messageCount ?? 0;
      const dateStr = session.updatedAt
        ? new Date(session.updatedAt).toLocaleDateString("en-US", {
            timeZone: USER_TIMEZONE,
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";

      const text = `${statusBadge} <b>${title}</b>\n📊 ${msgCount} msgs • 🕒 ${escapeHtml(dateStr)}`;

      const keyboard = new InlineKeyboard();
      if (!session.isActive) {
        keyboard.text("🔄 Switch", `session:switch:${session.id}`);
      }
      keyboard
        .text("📜 View", `session:view:${session.id}`)
        .text("🗑️ Delete", `session:delete:${session.id}`);

      await replyHtmlSafe(ctx, text, { reply_markup: keyboard });
    }
  } catch (err) {
    console.error("[bot:sessions] Error loading sessions:", err);
    await replyHtmlSafe(ctx, formatCommandError("Failed to load sessions", err));
  }
}
