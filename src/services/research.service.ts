import { z } from "zod";
import { env } from "../config/env.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";
import { redactSecrets } from "../utils/sanitize.js";

const TAVILY_FETCH_TIMEOUT_MS = 15_000;

export const TavilyResultItemSchema = z.object({
  title: z.string().optional(),
  url: z.string().optional(),
  content: z.string().optional(),
  published_date: z.string().nullish(),
  score: z.number().finite().optional(),
});

export const TavilySearchResponseSchema = z.object({
  answer: z.string().nullish(),
  results: z.array(TavilyResultItemSchema).default([]),
});

export type TavilySearchResponse = z.infer<typeof TavilySearchResponseSchema>;

function sanitizeHttpUrl(rawUrl?: string): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

export interface WebSearchOptions {
  maxResults?: number;
  topic?: "general" | "news";
  days?: number;
  includeAnswer?: boolean;
  includeDomains?: string[];
  excludeDomains?: string[];
  apiKey?: string;
}

export interface TavilySearchOutcome {
  status: "ok" | "quota_exceeded" | "error";
  answer: string | null;
  results: Array<{
    title?: string;
    url: string;
    content?: string;
    published_date?: string;
    score?: number;
  }>;
  error?: string;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string | null;
}

export interface WebSearchResult {
  answer: string | null;
  results: WebSearchResultItem[];
}

/**
 * Single deep Tavily HTTP client enforcing daily quota gating, request timeout,
 * secret redaction, response schema validation, and http(s) URL sanitization.
 */
export async function executeTavilySearch(
  query: string,
  options: WebSearchOptions = {}
): Promise<TavilySearchOutcome> {
  const apiKey = options.apiKey ?? env().TAVILY_API_KEY;
  const trimmed = query.trim();
  if (!trimmed) {
    return { status: "error", answer: null, results: [], error: "Search query cannot be empty." };
  }

  const usageCheck = await checkAndIncrementUsage("tavily");
  if (!usageCheck.allowed) {
    return {
      status: "quota_exceeded",
      answer: null,
      results: [],
      error: usageCheck.error ?? "Daily web search limit reached. Search is paused until tomorrow.",
    };
  }

  const rawMaxResults = options.maxResults ?? 5;
  const maxResults = Math.min(20, Math.max(1, Math.round(rawMaxResults)));
  const topic = options.topic ?? "general";
  const rawDays = options.days ?? (topic === "news" ? 1 : undefined);
  const days =
    typeof rawDays === "number" && Number.isFinite(rawDays)
      ? Math.min(365, Math.max(1, Math.round(rawDays)))
      : undefined;

  const payload: Record<string, unknown> = {
    query: trimmed,
    max_results: maxResults,
    search_depth: "basic",
    include_answer: options.includeAnswer ?? true,
    include_raw_content: false,
  };

  if (topic === "news") {
    payload.topic = "news";
    payload.days = days ?? 1;
  } else if (days !== undefined) {
    payload.days = days;
  }
  if (options.includeDomains && options.includeDomains.length > 0) {
    payload.include_domains = options.includeDomains;
  }
  if (options.excludeDomains && options.excludeDomains.length > 0) {
    payload.exclude_domains = options.excludeDomains;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error(`Tavily search timed out after ${TAVILY_FETCH_TIMEOUT_MS / 1000}s`));
  }, TAVILY_FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(apiKey ? rawMsg.replaceAll(apiKey, "[REDACTED]") : rawMsg);
    return { status: "error", answer: null, results: [], error: safeMsg };
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    const rawRedacted = apiKey ? errBody.replaceAll(apiKey, "[REDACTED]") : errBody;
    const safeErrBody = redactSecrets(rawRedacted);
    return {
      status: "error",
      answer: null,
      results: [],
      error: `Tavily search failed (${response.status} ${response.statusText}): ${safeErrBody}`,
    };
  }

  let rawData: unknown;
  try {
    rawData = await response.json();
  } catch (err) {
    return {
      status: "error",
      answer: null,
      results: [],
      error: `Failed to parse Tavily search response: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = TavilySearchResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    return {
      status: "error",
      answer: null,
      results: [],
      error: `Invalid Tavily search response shape: ${parsed.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ")}`,
    };
  }

  return {
    status: "ok",
    answer: parsed.data.answer ?? null,
    results: parsed.data.results.map((r) => ({
      title: r.title,
      url: sanitizeHttpUrl(r.url),
      content: r.content,
      published_date: r.published_date ?? undefined,
      score: r.score,
    })),
  };
}

export async function webSearchAction(
  query: string,
  optionsOrMaxResults: number | WebSearchOptions = 5
): Promise<WebSearchResult> {
  if (!query.trim()) {
    throw new Error("Search query cannot be empty.");
  }

  const options: WebSearchOptions =
    typeof optionsOrMaxResults === "number"
      ? { maxResults: optionsOrMaxResults }
      : optionsOrMaxResults;

  const outcome = await executeTavilySearch(query, options);
  if (outcome.status === "quota_exceeded") {
    return {
      answer: outcome.error ?? "Daily web search limit reached. Search is paused until tomorrow.",
      results: [],
    };
  }
  if (outcome.status === "error") {
    throw new Error(outcome.error ?? "Tavily search failed.");
  }

  return {
    answer: outcome.answer,
    results: outcome.results.map((r) => ({
      title: r.title?.trim() ? r.title : "Untitled",
      url: r.url,
      snippet: (r.content ?? "").slice(0, 600),
      publishedDate: r.published_date ?? null,
    })),
  };
}

export const webSearch = webSearchAction;
