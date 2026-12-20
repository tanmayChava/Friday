import type { Context } from "grammy";
import { searchChatHistory } from "../../services/session.service.js";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleHistory(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  const { USER_TIMEZONE } = env();
  const rawQuery = typeof ctx.match === "string" ? ctx.match.trim() : "";

  if (!rawQuery) {
    await replyHtmlSafe(
      ctx,
      "🔍 <b>Conversation History Search</b>\n\n" +
        "Search through all past chats, decisions, and instructions:\n" +
        "• Usage: <code>/history &lt;query&gt;</code>\n" +
        "• Example: <code>/history Railway deployment port</code>\n" +
        "• Example: <code>/history Supabase pgvector schema</code>"
    );
    return;
  }

  try {
    const results = await searchChatHistory(chatId, rawQuery, 6);

    if (results.length === 0) {
      await replyHtmlSafe(
        ctx,
        `🔍 <b>No historical messages found matching:</b> <i>${escapeHtml(rawQuery)}</i>`
      );
      return;
    }

    // Batch matches into one concise HTML card instead of flooding separate messages
    const cards = results.map((match) => {
      const sessionTitle = escapeHtml(match.sessionTitle ?? "Untitled Session");
      const roleLabel = match.role === "user" ? "👤 Boss" : "🤖 FRIDAY";
      const dateStr = match.createdAt
        ? new Date(match.createdAt).toLocaleDateString("en-US", {
            timeZone: USER_TIMEZONE,
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";
      const contentExcerpt =
        match.content.length > 280
          ? `${match.content.slice(0, 277)}...`
          : match.content;

      return (
        `🧵 <b>${sessionTitle}</b>\n` +
        `🏷️ ${roleLabel} • 🕒 <code>${escapeHtml(dateStr)}</code>\n` +
        `<blockquote>${escapeHtml(contentExcerpt)}</blockquote>`
      );
    });

    const body =
      `🔍 <b>History Matches for "${escapeHtml(rawQuery)}" (${results.length}):</b>\n\n` +
      cards.join("\n\n");
    await replyHtmlSafe(ctx, body);
  } catch (err) {
    console.error("[bot:history] Error searching history:", err);
    await replyHtmlSafe(ctx, formatCommandError("Failed to search conversation history", err));
  }
}
