import type { Context } from "grammy";
import { storeMemory } from "../../services/memory.service.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleRemember(ctx: Context): Promise<void> {
  const text = ctx.match;

  if (!text || typeof text !== "string" || text.trim().length === 0) {
    await replyHtmlSafe(
      ctx,
      "💡 <b>Usage</b>: <code>/remember &lt;fact to remember&gt;</code>\n\nExample: <code>/remember Favorite coffee is Flat White with oat milk</code>"
    );
    return;
  }

  const trimmed = text.trim();
  try {
    await storeMemory(trimmed, ["user_note"], 3);
    const rawPreview = trimmed.length > 3500 ? `${trimmed.slice(0, 3497)}...` : trimmed;
    await replyHtmlSafe(
      ctx,
      `✓ <b>Saved to long-term memory:</b>\n"${escapeHtml(rawPreview)}"`
    );
  } catch (error) {
    await replyHtmlSafe(ctx, formatCommandError("Could not store memory", error));
  }
}
