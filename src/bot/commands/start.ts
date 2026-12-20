import type { Context } from "grammy";
import { env } from "../../config/env.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { replyHtmlSafe } from "../../utils/telegram.js";

export async function handleStart(ctx: Context): Promise<void> {
  const { USER_NAME } = env();

  const welcomeMessage = `👋 <b>Online and ready, ${escapeHtml(USER_NAME)}.</b>

I am <b>FRIDAY</b>, your personal AI assistant.

Here is what I can do for you:
• <b>🧠 Long-Term Memory</b>: I remember your preferences, project details, and notes.
• <b>🔍 Web Search &amp; Research</b>: Live factual lookups powered by Tavily AI Search.
• <b>⏰ Smart Reminders</b>: Natural language reminder scheduling and minute-by-minute alerts.
• <b>📅 Daily Briefing</b>: Morning briefings with your agenda and reminders.

<b>Quick Commands:</b>
• <code>/briefing [HH:MM]</code> — View or set morning briefing delivery time
• <code>/reminders</code> — View and manage active reminders
• <code>/remember &lt;fact&gt;</code> — Save a personal note or preference
• <code>/memories [query]</code> — View, search, and delete stored memories
• <code>/search &lt;query&gt;</code> — Perform instant live web search
• <code>/clear</code> — Reset active conversation context
• <code>/status</code> — View system telemetry and health
• <code>/help</code> — Detailed commands guide

Or simply type any message or question, Boss!`;

  await replyHtmlSafe(ctx, welcomeMessage);
}
