import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { sendCriticalAlert } from "./alert.service.js";
import type { DataStore } from "../db/datastore.js";

export type TrackedResource = "llm" | "tavily";

interface DailyUsageRecord {
  date: string;
  llm: number;
  tavily: number;
  warnedLlm80: boolean;
  warnedTavily80: boolean;
}

let _currentUsage: DailyUsageRecord = {
  date: "",
  llm: 0,
  tavily: 0,
  warnedLlm80: false,
  warnedTavily80: false,
};

let _persistenceStore: DataStore | null = null;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

export function setCostTrackerStore(store: DataStore | null): void {
  _persistenceStore = store;
}

/**
 * Hydrates today's usage totals from activity_logs so restarts don't reset caps to 0.
 */
export async function hydrateDailyUsageFromStore(store?: DataStore): Promise<void> {
  const activeStore = store ?? _persistenceStore;
  if (!activeStore?.getActivityLogs) return;
  try {
    ensureCurrentDate();
    const today = _currentUsage.date;
    const logs = await activeStore.getActivityLogs("daily_usage", today);
    let llmTotal = 0;
    let tavilyTotal = 0;
    for (const row of logs) {
      const payload = row.payload as { date?: string; resource?: string; amount?: number } | null;
      if (payload?.date !== today) continue;
      const amt = typeof payload.amount === "number" && payload.amount > 0 ? payload.amount : 0;
      if (payload.resource === "llm") llmTotal += amt;
      else if (payload.resource === "tavily") tavilyTotal += amt;
    }
    if (llmTotal > _currentUsage.llm) _currentUsage.llm = llmTotal;
    if (tavilyTotal > _currentUsage.tavily) _currentUsage.tavily = tavilyTotal;
  } catch (err) {
    console.warn("[cost-tracker] Failed to hydrate daily usage from store:", err);
  }
}

function persistUsageAsync(resource: TrackedResource, amount: number, date: string): void {
  if (!_persistenceStore?.logActivity || amount <= 0) return;
  let userId: number | null = null;
  try {
    userId = env().TELEGRAM_ALLOWED_USER_ID;
  } catch {
    userId = null;
  }
  void _persistenceStore
    .logActivity(userId, "daily_usage", { date, resource, amount })
    .catch((err) => {
      console.warn("[cost-tracker] Failed to persist usage event:", err);
    });
}

function getTodayDateStr(): string {
  try {
    const tz = env().USER_TIMEZONE || "Asia/Kolkata";
    let fmt = dateFormatters.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz });
      if (dateFormatters.size >= 32) {
        const oldest = dateFormatters.keys().next().value;
        if (oldest !== undefined) dateFormatters.delete(oldest);
      }
      dateFormatters.set(tz, fmt);
    }
    return fmt.format(new Date());
  } catch {
    return new Date().toISOString().split("T")[0];
  }
}

function ensureCurrentDate(): void {
  const today = getTodayDateStr();
  if (_currentUsage.date !== today) {
    _currentUsage = {
      date: today,
      llm: 0,
      tavily: 0,
      warnedLlm80: false,
      warnedTavily80: false,
    };
  }
}

export function resetDailyUsage(): void {
  _currentUsage = {
    date: getTodayDateStr(),
    llm: 0,
    tavily: 0,
    warnedLlm80: false,
    warnedTavily80: false,
  };
}

export function getDailyUsage(resource: TrackedResource): { count: number; cap: number; percentage: number } {
  ensureCurrentDate();
  const cap = resource === "llm" ? env().DAILY_LLM_CALL_CAP : env().DAILY_TAVILY_CALL_CAP;
  const count = _currentUsage[resource];
  const percentage = cap > 0 ? (count / cap) * 100 : 0;
  return { count, cap, percentage };
}

async function maybeSend80Warning(resource: TrackedResource, newCount: number, cap: number, percentage: number): Promise<void> {
  const warnedFlag = resource === "llm" ? _currentUsage.warnedLlm80 : _currentUsage.warnedTavily80;
  if (warnedFlag || percentage < 80 || cap <= 0) return;

  logger.warn("quota_warning", { resource, count: newCount, cap, percentage: Math.round(percentage) });
  const sent = await sendCriticalAlert(
    "quota_warning",
    new Error(`Daily ${resource.toUpperCase()} usage reached ${Math.round(percentage)}% (${newCount}/${cap}).`),
    { resource, count: newCount, cap, percentage: Math.round(percentage) }
  );
  // Only mark warned after successful dispatch so transient failures don't silence warnings all day
  if (sent) {
    if (resource === "llm") _currentUsage.warnedLlm80 = true;
    else _currentUsage.warnedTavily80 = true;
  }
}

export async function recordUsage(resource: TrackedResource, amount = 1): Promise<void> {
  if (amount <= 0) return;
  ensureCurrentDate();
  const cap = resource === "llm" ? env().DAILY_LLM_CALL_CAP : env().DAILY_TAVILY_CALL_CAP;
  _currentUsage[resource] += amount;
  const newCount = _currentUsage[resource];
  const percentage = cap > 0 ? (newCount / cap) * 100 : 0;
  persistUsageAsync(resource, amount, _currentUsage.date);

  await maybeSend80Warning(resource, newCount, cap, percentage);
}

/**
 * Checks whether `resource` is strictly below `cap` (or `maxOverride` if lower)
 * and increments atomically in-process if allowed.
 */
export async function checkAndIncrementUsage(
  resource: TrackedResource,
  options?: { reserve?: number }
): Promise<{ allowed: boolean; count: number; cap: number; percentage: number; error?: string }> {
  ensureCurrentDate();
  const cap = resource === "llm" ? env().DAILY_LLM_CALL_CAP : env().DAILY_TAVILY_CALL_CAP;
  const reserve = options?.reserve ?? 0;
  const effectiveCap = reserve > 0 ? Math.max(0, cap - reserve) : cap;
  const currentCount = _currentUsage[resource];

  if (currentCount >= effectiveCap) {
    if (reserve === 0) {
      logger.warn("quota_exceeded", { resource, count: currentCount, cap });
      await sendCriticalAlert(
        "quota_exceeded",
        new Error(`Daily ${resource.toUpperCase()} call cap (${cap}) reached. Further calls refused.`),
        { resource, count: currentCount, cap }
      );
    }
    return {
      allowed: false,
      count: currentCount,
      cap,
      percentage: 100,
      error: `Daily ${resource.toUpperCase()} call limit of ${cap} reached. Service is paused until tomorrow to prevent unexpected costs.`,
    };
  }

  _currentUsage[resource] += 1;
  const newCount = _currentUsage[resource];
  const percentage = cap > 0 ? (newCount / cap) * 100 : 0;
  persistUsageAsync(resource, 1, _currentUsage.date);

  await maybeSend80Warning(resource, newCount, cap, percentage);

  return { allowed: true, count: newCount, cap, percentage };
}
