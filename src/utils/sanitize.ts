import { env } from "../config/env.js";

/**
 * Redacts any known sensitive credentials, API keys, URL-encoded secrets,
 * and common provider token patterns from a string.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let sanitized = text;

  try {
    const config = env();
    const sensitiveValues = [
      config.GEMINI_API_KEY,
      config.TAVILY_API_KEY,
      config.TELEGRAM_BOT_TOKEN,
      config.SUPABASE_SERVICE_ROLE_KEY,
      config.GROQ_API_KEY,
      config.OPENAI_API_KEY,
      config.TELEGRAM_WEBHOOK_SECRET,
    ].filter(
      (v): v is string =>
        typeof v === "string" && v.length >= 8 && !v.startsWith("mock_")
    );

    for (const secret of sensitiveValues) {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        sanitized = sanitized.replaceAll(encoded, "[REDACTED]");
      }
    }
  } catch {
    // If env is not initialized yet or in early startup
  }

  // Defense-in-depth pattern scrubbing for unexpected/upstream tokens
  sanitized = sanitized
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED_TG_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,45}\b/g, "[REDACTED_KEY]")
    .replace(/\btvly-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/\bgsk_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]");

  return sanitized;
}

/**
 * Escapes characters with special meaning in SQL LIKE / ILIKE patterns (%, _, \).
 */
export function escapeSqlWildcards(input: string): string {
  return input.replace(/[%_\\]/g, "\\$&");
}

/**
 * Escapes Telegram Legacy Markdown special characters outside code spans.
 */
export function escapeMarkdownText(text: string): string {
  return text.replace(/([\\_*[\]`])/g, "\\$1");
}

/**
 * Encodes parentheses inside Markdown link URLs so `[title](url)` stays valid in Telegram.
 */
export function escapeMarkdownUrl(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/**
 * Escapes HTML special characters for safe interpolation inside Telegram HTML mode.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Sanitizes an href URL for Telegram HTML `<a href="...">` tags.
 * Only permits http://, https://, and mailto: schemes.
 */
export function sanitizeTelegramUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return null;
  }
  return escapeHtml(trimmed);
}

/**
 * Strips basic Telegram HTML tags and unescapes entities for plain-text fallbacks.
 */
export function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/**
 * Converts CommonMark / LLM Markdown into valid Telegram HTML (`parse_mode: "HTML"`).
 * Handles fenced code blocks, inline code, headings, blockquotes, bold, italic,
 * strikethrough, and http(s)/mailto links while HTML-escaping all literal text.
 */
export function markdownToTelegramHtml(input: string): string {
  if (!input) return "";

  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const token = `\x00TGPH_${placeholders.length}\x00`;
    placeholders.push(html);
    return token;
  };

  // 1. Protect fenced code blocks (```lang\n...\n```)
  let text = input.replace(
    /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const escapedCode = escapeHtml(code.replace(/\n$/, ""));
      if (lang) {
        return stash(
          `<pre><code class="language-${escapeHtml(lang)}">${escapedCode}</code></pre>`
        );
      }
      return stash(`<pre>${escapedCode}</pre>`);
    }
  );

  // 2. Protect inline code spans (`...`)
  text = text.replace(/`([^`\r\n]+)`/g, (_m, code: string) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // 3. Extract Markdown links before escaping HTML so URLs aren't double-escaped
  // Supports one level of balanced parentheses in URLs (e.g. Wikipedia links)
  text = text.replace(
    /\[([^\]\r\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g,
    (_m, label: string, rawUrl: string) => {
      const safeUrl = sanitizeTelegramUrl(rawUrl);
      if (!safeUrl) {
        return stash(`${escapeHtml(label)} (${escapeHtml(rawUrl)})`);
      }
      return stash(`<a href="${safeUrl}">${escapeHtml(label)}</a>`);
    }
  );

  // 4. Escape all remaining raw HTML characters in prose
  text = escapeHtml(text);

  // 5. Block-level transforms: headings and blockquotes
  const lines = text.split("\n");
  const outLines: string[] = [];
  let inQuote = false;
  let quoteLines: string[] = [];

  const flushQuote = () => {
    if (inQuote) {
      outLines.push(`<blockquote>${quoteLines.join("\n")}</blockquote>`);
      inQuote = false;
      quoteLines = [];
    }
  };

  for (const rawLine of lines) {
    const quoteMatch = rawLine.match(/^&gt;\s?(.*)$/);
    if (quoteMatch) {
      inQuote = true;
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const headingMatch = rawLine.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      outLines.push(`<b>${headingMatch[1].trim()}</b>`);
      continue;
    }
    outLines.push(rawLine);
  }
  flushQuote();

  text = outLines.join("\n");

  // 6. Inline formatting transforms
  // Bold+Italic (***text***)
  text = text.replace(/\*\*\*([^*\r\n]+)\*\*\*/g, "<b><i>$1</i></b>");
  // Bold (**text** or __text__)
  text = text.replace(/\*\*([^*\r\n]+)\*\*/g, "<b>$1</b>");
  text = text.replace(/__([^_\r\n]+)__/g, "<b>$1</b>");
  // Strikethrough (~~text~~)
  text = text.replace(/~~([^~\r\n]+)~~/g, "<s>$1</s>");
  // Italic (*text* or _text_) — avoid matching snake_case identifiers
  text = text.replace(/(^|[\s(>&"])\*([^*\s][^*\r\n]*?)\*(?=$|[\s).,!?:;<"&])/g, "$1<i>$2</i>");
  text = text.replace(/(^|[\s(>&"])_([^_\s][^_\r\n]*?)_(?=$|[\s).,!?:;<"&])/g, "$1<i>$2</i>");

  // 7. Restore stashed HTML fragments
  text = text.replace(/\x00TGPH_(\d+)\x00/g, (_m, idx: string) => {
    return placeholders[Number(idx)] ?? "";
  });

  return text;
}
