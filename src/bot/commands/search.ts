import type { Context } from "grammy";
import { webSearchAction } from "../../services/research.service.js";
import { chunkMessage } from "../../utils/chunk.js";
import { escapeHtml, sanitizeTelegramUrl } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleSearch(ctx: Context): Promise<void> {
  const query = ctx.match;

  if (!query || typeof query !== "string" || query.trim().length === 0) {
    await replyHtmlSafe(
      ctx,
      "💡 <b>Usage</b>: <code>/search &lt;query&gt;</code>\n\nExample: <code>/search Next.js 15 breaking changes</code>"
    );
    return;
  }

  void ctx.replyWithChatAction("typing").catch(() => {});

  try {
    const result = await webSearchAction(query.trim(), { maxResults: 3 });

    const blocks: string[] = [
      `🔍 <b>Search Results for:</b> <i>${escapeHtml(query.trim())}</i>`,
    ];

    if (result.answer) {
      const answerChunks = chunkMessage(result.answer, 3400);
      blocks.push(`<b>Summary</b>: ${escapeHtml(answerChunks[0])}`);
      for (const extra of answerChunks.slice(1)) {
        blocks.push(escapeHtml(extra));
      }
    }

    if (result.results.length > 0) {
      blocks.push(`<b>Sources</b>:`);
      for (const item of result.results) {
        const title = escapeHtml(item.title.replace(/[[\]]/g, "").trim() || "Source");
        const safeUrl = sanitizeTelegramUrl(item.url);
        const snippet = escapeHtml(item.snippet);
        if (safeUrl) {
          blocks.push(`• <a href="${safeUrl}">${title}</a>\n  ${snippet}`);
        } else {
          blocks.push(`• <b>${title}</b>\n  ${snippet}`);
        }
      }
    } else {
      blocks.push("No direct results found.");
    }

    // Group pre-escaped HTML blocks into chunks <= 3900 chars without double-escaping
    const messages: string[] = [];
    let current = "";
    for (const block of blocks) {
      const candidate = current ? `${current}\n\n${block}` : block;
      if (candidate.length <= 3900) {
        current = candidate;
      } else {
        if (current) messages.push(current);
        current = block.length <= 3900 ? block : block.slice(0, 3897) + "...";
      }
    }
    if (current) messages.push(current);

    for (const msg of messages) {
      await replyHtmlSafe(ctx, msg, { link_preview_options: { is_disabled: true } });
    }
  } catch (error) {
    await replyHtmlSafe(ctx, formatCommandError("Search failed", error));
  }
}
