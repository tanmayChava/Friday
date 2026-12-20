import type { Context } from "grammy";
import { InlineKeyboard } from "grammy";
import { listActiveReminders } from "../../services/reminder.service.js";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe, formatCommandError } from "../../utils/telegram.js";

const MAX_DISPLAYED_REMINDERS = 10;

export async function handleReminders(ctx: Context): Promise<void> {
  const { TELEGRAM_ALLOWED_USER_ID, USER_TIMEZONE } = env();

  try {
    const allReminders = await listActiveReminders(TELEGRAM_ALLOWED_USER_ID, 25);

    if (allReminders.length === 0) {
      await replyHtmlSafe(ctx, "📋 <b>No active reminders.</b> All caught up, Boss!");
      return;
    }

    const reminders = allReminders.slice(0, MAX_DISPLAYED_REMINDERS);
    const extraNote =
      allReminders.length > reminders.length
        ? ` (showing first ${reminders.length} of ${allReminders.length})`
        : "";
    await replyHtmlSafe(ctx, `📋 <b>Active Reminders (${allReminders.length})${extraNote}:</b>`);

    for (const reminder of reminders) {
      const timeStr = new Date(reminder.trigger_at).toLocaleString("en-IN", {
        timeZone: USER_TIMEZONE,
        dateStyle: "medium",
        timeStyle: "short",
      });

      const keyboard = new InlineKeyboard()
        .text("⏰ +15m", `snooze:${reminder.id}:15`)
        .text("⏰ +1h", `snooze:${reminder.id}:60`)
        .text("❌ Cancel", `cancel:${reminder.id}`);

      const recurringBadge = reminder.is_recurring ? " 🔁" : "";

      await replyHtmlSafe(
        ctx,
        `• <b>${escapeHtml(reminder.message)}</b>${recurringBadge}\n  📅 Scheduled for: <code>${escapeHtml(timeStr)}</code>`,
        { reply_markup: keyboard }
      );
    }
  } catch (error) {
    await replyHtmlSafe(ctx, formatCommandError("Failed to load reminders", error));
  }
}
