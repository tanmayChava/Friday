import type { Context } from "grammy";
import { env } from "../../config/env.js";
import { getDataStore } from "../../db/datastore-provider.js";
import { getCurrentBriefingTime } from "../../services/scheduler.service.js";
import { getConfiguredModelName, getEffectiveProvider } from "../../services/model.service.js";
import { escapeHtml, redactSecrets } from "../../utils/sanitize.js";
import { replyHtmlSafe } from "../../utils/telegram.js";

export async function handleStatus(ctx: Context): Promise<void> {
  const {
    TELEGRAM_ALLOWED_USER_ID,
    GROQ_API_KEY,
    OPENAI_API_KEY,
    USER_TIMEZONE,
    USER_NAME,
    NODE_ENV,
  } = env();
  const store = getDataStore();

  let dbStatus = "🟢 Connected";
  let overallStatus = "🟢 All Systems Operational";
  let memoryCountStr = "N/A";
  let reminderCountStr = "N/A";

  try {
    const memoryCount = await store.getMemoryCount(TELEGRAM_ALLOWED_USER_ID);
    const reminderCount = await store.getActiveReminderCount(TELEGRAM_ALLOWED_USER_ID);
    memoryCountStr = String(memoryCount);
    reminderCountStr = String(reminderCount);
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : "Error");
    dbStatus = `🔴 Disconnected (${escapeHtml(safeErr)})`;
    overallStatus = "⚠️ Degraded (Database Unreachable)";
  }

  const uptimeSeconds = Math.floor(process.uptime());
  const hours = Math.floor(uptimeSeconds / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);

  const effectiveProvider = getEffectiveProvider();
  const modelLabel = getConfiguredModelName(effectiveProvider);
  const briefingTime = getCurrentBriefingTime();

  const groqStatus = GROQ_API_KEY ? "Ready" : "Not Configured";
  const openaiStatus = OPENAI_API_KEY ? "Ready" : "Not Configured";

  const statusText = `📊 <b>FRIDAY Telemetry &amp; Status</b>

• <b>Status</b>: ${overallStatus}
• <b>Database</b>: ${dbStatus}
• <b>AI Provider</b>: <code>${escapeHtml(effectiveProvider)}</code> (${escapeHtml(modelLabel)})
• <b>Fallbacks</b>: Groq (${groqStatus}), OpenAI (${openaiStatus})
• <b>Environment</b>: <code>${escapeHtml(NODE_ENV)}</code>
• <b>User</b>: ${escapeHtml(USER_NAME)}
• <b>Timezone</b>: <code>${escapeHtml(USER_TIMEZONE)}</code>
• <b>Daily Briefing</b>: <code>${escapeHtml(briefingTime)}</code> (${escapeHtml(USER_TIMEZONE)})
• <b>Uptime</b>: <code>${hours}h ${minutes}m</code>
• <b>Stored Memories</b>: <code>${memoryCountStr}</code>
• <b>Active Reminders</b>: <code>${reminderCountStr}</code>
• <b>Node.js</b>: <code>${escapeHtml(process.version)}</code>`;

  await replyHtmlSafe(ctx, statusText);
}
