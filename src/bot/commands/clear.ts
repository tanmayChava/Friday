import type { Context } from "grammy";
import { clearConversation } from "../../services/context.service.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleClear(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  try {
    await clearConversation(chatId);
    await replyHtmlSafe(
      ctx,
      "🧹 <b>Session archived.</b> Starting fresh with a new thread, Boss!\n\n<i>Past conversations are preserved and accessible via <code>/sessions</code> and <code>/history</code>.</i>"
    );
  } catch (error) {
    await replyHtmlSafe(ctx, formatCommandError("Failed to clear context", error));
  }
}
