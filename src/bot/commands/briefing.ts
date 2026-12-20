import type { Context } from "grammy";
import { updateBriefingTime, getCurrentBriefingTime } from "../../services/scheduler.service.js";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

export async function handleBriefing(ctx: Context): Promise<void> {
  const text = ctx.match;
  const { USER_TIMEZONE } = env();

  // If no argument provided, show current briefing time
  if (!text || typeof text !== "string" || text.trim().length === 0) {
    const current = getCurrentBriefingTime();
    await replyHtmlSafe(
      ctx,
      `📅 <b>Daily Morning Briefing Status</b>\n\n• <b>Current Time</b>: <code>${escapeHtml(current)}</code> (<code>${escapeHtml(USER_TIMEZONE)}</code>)\n\n💡 To change it, type:\n<code>/briefing HH:MM</code> or <code>/briefing 8:30am</code> or simply tell me in chat: <i>"Change my daily briefing to 8:30 AM"</i>`
    );
    return;
  }

  const rawTime = text.trim();

  try {
    const result = await updateBriefingTime(rawTime);
    await replyHtmlSafe(
      ctx,
      `✓ <b>Daily Briefing Updated!</b>\n\nI will now deliver your morning briefing every day at <code>${escapeHtml(result.time)}</code> (${escapeHtml(USER_TIMEZONE)}), Boss.`
    );
  } catch (error) {
    await replyHtmlSafe(ctx, formatCommandError("Invalid Time Format", error));
  }
}
