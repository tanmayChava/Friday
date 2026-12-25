import type { Context } from "grammy";
import { chunkMessage } from "./chunk.js";
import { markdownToTelegramHtml, stripHtmlTags, redactSecrets, escapeHtml } from "./sanitize.js";

const MAX_TELEGRAM_MSG_LEN = 4096;

/**
 * Extracts Telegram retry_after seconds from a 429 Too Many Requests error, if present.
 */
function getRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const retryAfter = (err as any)?.parameters?.retry_after;
  if (typeof retryAfter === "number" && retryAfter > 0 && retryAfter <= 30) {
    return retryAfter * 1000;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/retry after (\d+)/i);
  if (match) {
    const secs = Number(match[1]);
    if (secs > 0 && secs <= 30) return secs * 1000;
  }
  return null;
}

/**
 * Executes a Telegram send action with single bounded 429 retry backoff.
 */
export async function withTelegramRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const waitMs = getRetryAfterMs(err);
    if (waitMs !== null) {
      await new Promise((r) => setTimeout(r, waitMs));
      return fn();
    }
    throw err;
  }
}

/**
 * Sends an HTML-formatted reply safely via grammY Context, with 429 retry,
 * length truncation, and plain-text fallback guarded against double-throwing.
 */
export async function replyHtmlSafe(
  ctx: Context,
  htmlText: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const truncated =
    htmlText.length > MAX_TELEGRAM_MSG_LEN
      ? `${htmlText.slice(0, MAX_TELEGRAM_MSG_LEN - 20)}...`
      : htmlText;

  try {
    await withTelegramRetry(() =>
      ctx.reply(truncated, {
        ...extra,
        parse_mode: "HTML",
      } as any)
    );
  } catch {
    try {
      const plain = stripHtmlTags(truncated).slice(0, MAX_TELEGRAM_MSG_LEN);
      await withTelegramRetry(() => ctx.reply(plain, extra as any));
    } catch (fallbackErr) {
      console.warn(
        "[telegram] Failed to send reply fallback:",
        redactSecrets(fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr))
      );
    }
  }
}

/**
 * Edits a Telegram message with HTML formatting, falling back to plain text
 * without double-throwing if entity parsing or editing fails.
 */
export async function editHtmlSafe(
  ctx: Pick<Context, "editMessageText">,
  htmlText: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const truncated =
    htmlText.length > MAX_TELEGRAM_MSG_LEN
      ? `${htmlText.slice(0, MAX_TELEGRAM_MSG_LEN - 20)}...`
      : htmlText;

  try {
    await withTelegramRetry(() =>
      ctx.editMessageText(truncated, {
        ...extra,
        parse_mode: "HTML",
      } as any)
    );
  } catch {
    try {
      const plain = stripHtmlTags(truncated).slice(0, MAX_TELEGRAM_MSG_LEN);
      await withTelegramRetry(() => ctx.editMessageText(plain, extra as any));
    } catch {
      // Ignore secondary edit errors (e.g. message deleted or unchanged)
    }
  }
}

/**
 * Sends an HTML-formatted message directly via a Telegram API client,
 * with 429 retry, truncation, and plain-text fallback.
 */
export async function sendHtmlWithFallback(
  api: { sendMessage(chatId: number, text: string, other?: any): Promise<unknown> },
  chatId: number,
  htmlText: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  const truncated =
    htmlText.length > MAX_TELEGRAM_MSG_LEN
      ? `${htmlText.slice(0, MAX_TELEGRAM_MSG_LEN - 32)}\n... [truncated]`
      : htmlText;

  try {
    await withTelegramRetry(() =>
      api.sendMessage(chatId, truncated, {
        ...extra,
        parse_mode: "HTML",
      })
    );
  } catch {
    const plain = stripHtmlTags(truncated).slice(0, MAX_TELEGRAM_MSG_LEN);
    await withTelegramRetry(() => api.sendMessage(chatId, plain, extra));
  }
}

/**
 * Chunks Markdown text BEFORE converting each chunk to Telegram HTML so tags
 * and code blocks stay balanced across chunk boundaries.
 */
export function chunkMarkdownAsHtml(markdown: string, maxRawChunk = 3400): string[] {
  const rawChunks = chunkMessage(markdown, maxRawChunk);
  return rawChunks.flatMap((chunk) => {
    const html = markdownToTelegramHtml(chunk);
    if (html.length <= MAX_TELEGRAM_MSG_LEN) {
      return [html];
    }
    // Safety fallback if HTML entity expansion pushed a single chunk over 4096 chars
    return chunkMessage(stripHtmlTags(html), 4000).map((part) => escapeHtml(part));
  });
}

/**
 * Formats a safe, redacted HTML error message for Telegram command responses.
 */
export function formatCommandError(prefix: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown error";
  const safe = redactSecrets(raw).slice(0, 800);
  return `⚠️ ${escapeHtml(prefix)}: ${escapeHtml(safe)}`;
}
