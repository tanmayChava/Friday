/**
 * Parses and normalizes various time formats into 24-hour HH:MM format.
 * Supports:
 * - 24-hour: "07:00", "18:30", "7:00", "8:30"
 * - 12-hour: "8:30am", "8:30 AM", "08:30 am", "7pm", "7 PM", "12:00am", "12:30pm"
 */
export function parseTimeString(input: string): string {
  const trimmed = input.trim();

  // 1. Try 12-hour AM/PM format (e.g., "8:30am", "8:30 AM", "8.30am", "7pm", "7 PM")
  const ampmRegex = /^(\d{1,2})(?:[:.]([0-5]\d))?\s*(am|pm)$/i;
  const ampmMatch = trimmed.match(ampmRegex);

  if (ampmMatch) {
    let hour = parseInt(ampmMatch[1], 10);
    const minute = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const period = ampmMatch[3].toLowerCase();

    if (hour < 1 || hour > 12) {
      throw new Error(`Invalid time format: hour must be between 1 and 12 for AM/PM format.`);
    }

    if (period === "am") {
      if (hour === 12) hour = 0;
    } else if (period === "pm") {
      if (hour !== 12) hour += 12;
    }

    const hh = hour.toString().padStart(2, "0");
    const mm = minute.toString().padStart(2, "0");
    return `${hh}:${mm}`;
  }

  // 2. Try 24-hour format (e.g., "08:30", "8:30", "08.30", "19:00", "23:59")
  const hour24Regex = /^([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.][0-5]\d)?$/;
  const hour24Match = trimmed.match(hour24Regex);

  if (hour24Match) {
    const hh = hour24Match[1].padStart(2, "0");
    const mm = hour24Match[2];
    return `${hh}:${mm}`;
  }

  throw new Error(
    `Invalid time format: "${input}". Please use HH:MM (e.g. 08:30, 19:00) or AM/PM (e.g. 8:30am, 7pm).`
  );
}

const cachedFormatters = new Map<string, Intl.DateTimeFormat>();
const MAX_CACHED_FORMATTERS = 64;

/**
 * Returns a bounded-LRU cached Intl.DateTimeFormat instance keyed by locale,
 * timezone, and formatting options to avoid repeated formatter construction.
 */
export function getCachedDateTimeFormat(
  locale: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let formatter = cachedFormatters.get(key);
  if (formatter) {
    // Refresh insertion order for true LRU eviction
    cachedFormatters.delete(key);
    cachedFormatters.set(key, formatter);
    return formatter;
  }
  formatter = new Intl.DateTimeFormat(locale, options);
  if (cachedFormatters.size >= MAX_CACHED_FORMATTERS) {
    const oldestKey = cachedFormatters.keys().next().value;
    if (oldestKey !== undefined) cachedFormatters.delete(oldestKey);
  }
  cachedFormatters.set(key, formatter);
  return formatter;
}

function getTzDateTimeFormatter(timezone: string): Intl.DateTimeFormat {
  return getCachedDateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

function getTimezoneOffsetMs(timezone: string, utcMs: number): number {
  const parts = getTzDateTimeFormatter(timezone).formatToParts(new Date(utcMs));
  let tzYear = 0;
  let tzMonth = 0;
  let tzDay = 0;
  let tzHour = 0;
  let tzMinute = 0;
  let tzSecond = 0;

  for (const p of parts) {
    switch (p.type) {
      case "year":
        tzYear = parseInt(p.value, 10);
        break;
      case "month":
        tzMonth = parseInt(p.value, 10);
        break;
      case "day":
        tzDay = parseInt(p.value, 10);
        break;
      case "hour":
        tzHour = parseInt(p.value, 10);
        break;
      case "minute":
        tzMinute = parseInt(p.value, 10);
        break;
      case "second":
        tzSecond = parseInt(p.value, 10);
        break;
    }
  }

  const msRemainder = ((utcMs % 1000) + 1000) % 1000;
  const tzAsUtcMs = Date.UTC(tzYear, tzMonth - 1, tzDay, tzHour, tzMinute, tzSecond, msRemainder);
  return tzAsUtcMs - utcMs;
}

function getCalendarPartsInTimezone(
  timezone: string,
  baseDate: Date
): { year: number; month: number; day: number } {
  const parts = getTzDateTimeFormatter(timezone).formatToParts(baseDate);
  let year = 0;
  let month = 0;
  let day = 0;

  for (const p of parts) {
    switch (p.type) {
      case "year":
        year = parseInt(p.value, 10);
        break;
      case "month":
        month = parseInt(p.value, 10);
        break;
      case "day":
        day = parseInt(p.value, 10);
        break;
    }
  }

  return { year, month, day };
}

function getTimeInTimezoneFromCalendarParts(
  timezone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number
): string {
  const targetLocalAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  // Two-pass refinement handles DST transitions where targetLocalAsUtcMs and exactUtcMs differ in offset
  const firstPassMs = targetLocalAsUtcMs - getTimezoneOffsetMs(timezone, targetLocalAsUtcMs);
  const exactUtcMs = targetLocalAsUtcMs - getTimezoneOffsetMs(timezone, firstPassMs);
  return new Date(exactUtcMs).toISOString();
}

function getTimeInTimezoneISO(
  timezone: string,
  baseDate: Date,
  hour: number,
  minute: number,
  second: number,
  ms: number
): string {
  const { year, month, day } = getCalendarPartsInTimezone(timezone, baseDate);
  return getTimeInTimezoneFromCalendarParts(timezone, year, month, day, hour, minute, second, ms);
}

/**
 * Computes the previous calendar date (YYYY-MM-DD) and target HH:MM ISO timestamp
 * in the given timezone without assuming every local day is 24 hours (DST-safe).
 */
export function getPreviousDateTargetTimeISO(
  timeStr: string,
  timezone: string,
  baseDate: Date = new Date()
): { dateStr: string; targetIso: string } {
  const { year, month, day } = getCalendarPartsInTimezone(timezone, baseDate);
  const [targetHour, targetMinute] = timeStr.split(":").map(Number);
  const prevUtcDate = new Date(Date.UTC(year, month - 1, day - 1));
  const dateStr = prevUtcDate.toISOString().slice(0, 10);
  const targetIso = getTimeInTimezoneFromCalendarParts(
    timezone,
    year,
    month,
    day - 1,
    targetHour,
    targetMinute,
    0,
    0
  );
  return { dateStr, targetIso };
}

/**
 * Computes the ISO string representing 23:59:59.999 in the target timezone for a given date.
 */
export function getEndOfDayISO(timezone: string, baseDate: Date = new Date()): string {
  return getTimeInTimezoneISO(timezone, baseDate, 23, 59, 59, 999);
}

/**
 * Computes the ISO string representing HH:MM:00.000 in the target timezone for a given date.
 */
export function getTargetTimeISO(timeStr: string, timezone: string, baseDate: Date = new Date()): string {
  const [targetHour, targetMinute] = timeStr.split(":").map(Number);
  return getTimeInTimezoneISO(timezone, baseDate, targetHour, targetMinute, 0, 0);
}
