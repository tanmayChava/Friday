import type { Context } from "grammy";
import { replyHtmlSafe } from "../../utils/telegram.js";

export async function handleHelp(ctx: Context): Promise<void> {
  const helpText = `📖 <b>FRIDAY User Guide &amp; Commands</b>

<b>💬 Conversational Intelligence</b>
Simply send any natural language message:
• <i>"What are the latest updates on TypeScript 5.8?"</i> (auto web search)
• <i>"Remember that my server IP is 192.168.1.100"</i> (auto memory store)
• <i>"Remind me tomorrow at 9 AM to review the pull request"</i> (auto reminder)

<b>⚡ Direct Slash Commands</b>
• <code>/start</code> — Initialize and display status
• <code>/briefing [HH:MM]</code> — View or customize daily morning briefing time
• <code>/reminders</code> — List all active reminders with Snooze / Cancel buttons
• <code>/remember &lt;note&gt;</code> — Explicitly store a memory or fact
• <code>/memories [query]</code> — View, search, and manage stored memories
• <code>/search &lt;query&gt;</code> — Instant web search with citations
• <code>/sessions</code> — View and switch between conversation threads
• <code>/history [query]</code> — Search past conversation transcripts and decisions
• <code>/clear</code> — Archive current session and start a fresh thread
• <code>/status</code> — View model, provider, timezone, and memory stats
• <code>/help</code> — Display this guide

<b>🔒 Security</b>
FRIDAY is locked to your Telegram User ID. Unauthorized messages are dropped silently.`;

  await replyHtmlSafe(ctx, helpText);
}
