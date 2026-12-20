import type { Bot } from "grammy";
import { switchSession, deleteSession } from "../../services/session.service.js";
import { getDataStore } from "../../db/datastore-provider.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe } from "../../utils/telegram.js";

export function registerSessionCallbacks(bot: Bot): void {
  // Callback query handlers for session management
  bot.callbackQuery(/^session:switch:([a-f0-9-]+)$/i, async (ctx) => {
    const sessionId = ctx.match[1];
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    try {
      const switched = await switchSession(chatId, sessionId);
      await ctx.answerCallbackQuery({ text: "Session switched!" });
      const title = switched.title ?? "Untitled Session";
      await ctx
        .editMessageText(
          `🔄 <b>Switched active session to:</b> <i>${escapeHtml(title)}</i>\nContext restored. You can continue this discussion now, Boss!`,
          { parse_mode: "HTML" }
        )
        .catch(async () => {
          await ctx
            .editMessageText(
              `🔄 Switched active session to: ${title}\nContext restored. You can continue this discussion now, Boss!`
            )
            .catch(() => {});
        });
    } catch (err) {
      console.error("[bot:session_switch] Error switching session:", err);
      await ctx.answerCallbackQuery({ text: "Failed to switch session." }).catch(() => {});
    }
  });

  bot.callbackQuery(/^session:view:([a-f0-9-]+)$/i, async (ctx) => {
    const sessionId = ctx.match[1];
    const chatId = ctx.chat?.id;
    const store = getDataStore();

    try {
      const session = await store.getSession(sessionId);
      if (!session || (chatId !== undefined && session.telegramChatId !== chatId)) {
        await ctx.answerCallbackQuery({ text: "Session not found." }).catch(() => {});
        return;
      }
      const messages = await store.getSessionMessages(sessionId, 10);
      await ctx.answerCallbackQuery();

      if (messages.length === 0) {
        await replyHtmlSafe(ctx, "📜 <i>This session contains no messages.</i>");
        return;
      }

      const turnBlocks = messages.map((m) => {
        const role = m.role === "user" ? "👤 <b>Boss</b>" : "🤖 <b>FRIDAY</b>";
        const snippet = m.content.length > 300 ? `${m.content.slice(0, 297)}...` : m.content;
        return `${role}:\n${escapeHtml(snippet)}`;
      });

      const header = `📜 <b>Transcript Preview (Last ${messages.length} messages):</b>`;
      const outChunks: string[] = [];
      let current = header;
      for (const block of turnBlocks) {
        const candidate = `${current}\n\n---\n\n${block}`;
        if (candidate.length <= 3900) {
          current = candidate;
        } else {
          outChunks.push(current);
          current = block;
        }
      }
      if (current) outChunks.push(current);

      for (const chunk of outChunks) {
        await replyHtmlSafe(ctx, chunk);
      }
    } catch (err) {
      console.error("[bot:session_view] Error viewing session:", err);
      await ctx.answerCallbackQuery({ text: "Failed to load session transcript." }).catch(() => {});
    }
  });

  bot.callbackQuery(/^session:delete:([a-f0-9-]+)$/i, async (ctx) => {
    const sessionId = ctx.match[1];
    const chatId = ctx.chat?.id;

    try {
      await deleteSession(sessionId, undefined, chatId);
      await ctx.answerCallbackQuery({ text: "Session deleted." });
      await ctx
        .editMessageText("🗑️ <b>Session and its messages deleted.</b>", {
          parse_mode: "HTML",
        })
        .catch(async () => {
          await ctx.editMessageText("🗑️ Session and its messages deleted.").catch(() => {});
        });
    } catch (err) {
      console.error("[bot:session_delete] Error deleting session:", err);
      await ctx.answerCallbackQuery({ text: "Failed to delete session." }).catch(() => {});
    }
  });
}
