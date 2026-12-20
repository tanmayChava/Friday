import type { Context } from "grammy";
import { InlineKeyboard } from "grammy";
import { listMemories, searchMemories } from "../../services/memory.service.js";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleMemories(ctx: Context): Promise<void> {
  const { USER_TIMEZONE } = env();
  const rawQuery = typeof ctx.match === "string" ? ctx.match.trim() : "";

  try {
    const isSearch = rawQuery.length > 0;
    const memories = isSearch
      ? await searchMemories(rawQuery, 10)
      : await listMemories(10);

    if (memories.length === 0) {
      if (isSearch) {
        await replyHtmlSafe(
          ctx,
          `🧠 <b>No memories found matching:</b> <i>${escapeHtml(rawQuery)}</i>`
        );
      } else {
        await replyHtmlSafe(
          ctx,
          "🧠 <b>No memories stored yet.</b>\nUse <code>/remember &lt;fact&gt;</code> to save personal preferences or notes, Boss!"
        );
      }
      return;
    }

    const header = isSearch
      ? `🧠 <b>Memories Matching:</b> <i>${escapeHtml(rawQuery)}</i> (${memories.length})`
      : `🧠 <b>Stored Long-Term Memories (${memories.length}):</b>`;

    await replyHtmlSafe(ctx, header);

    for (const mem of memories) {
      const dateStr = mem.created_at
        ? new Date(mem.created_at).toLocaleDateString("en-US", {
            timeZone: USER_TIMEZONE,
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "";

      const escapedTagsBadge =
        mem.tags && mem.tags.length > 0
          ? ` [${mem.tags.map(escapeHtml).join(", ")}]`
          : "";
      const dateSuffix = dateStr ? `  📅 Saved: <code>${escapeHtml(dateStr)}</code>` : "";
      const keyboard = new InlineKeyboard().text("❌ Delete", `memory:delete:${mem.id}`);

      const rawPreview =
        mem.content.length > 3500 ? `${mem.content.slice(0, 3497)}...` : mem.content;
      const text = `• <b>${escapeHtml(rawPreview)}</b>${escapedTagsBadge}\n${dateSuffix}`;

      await replyHtmlSafe(ctx, text, { reply_markup: keyboard });
    }
  } catch (error) {
    console.error("[bot:memories] Error fetching memories:", error);
    await replyHtmlSafe(ctx, formatCommandError("Failed to load memories", error));
  }
}
