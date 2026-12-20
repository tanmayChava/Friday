import { parseTimeString } from "../utils/time.js";
import type { DataStore } from "../db/datastore.js";
import { getDataStore } from "../db/datastore-provider.js";
import { env } from "../config/env.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";

// ─── Live Briefing Types & Definitions ───────────────────────────────────────

export interface BriefingSubQuery {
  query: string;
  count: number;
}

export interface BriefingCategory {
  category: string;
  label?: string;
  emoji: string;
  query?: string;
  count?: number;
  includeDomains?: string[];
  subQueries?: BriefingSubQuery[];
}

export type BriefingCategoryDefinition = BriefingCategory;

export const BRIEFING_CATEGORIES: BriefingCategory[] = [
  {
    category: "International",
    label: "International",
    emoji: "🌐",
    query:
      "world news international geopolitics diplomacy foreign affairs conflicts treaties today",
    count: 5,
    includeDomains: [
      "reuters.com",
      "apnews.com",
      "bloomberg.com",
      "bbc.com",
      "ft.com",
      "wsj.com",
      "aljazeera.com",
      "theguardian.com",
    ],
  },
  {
    category: "AI & Technology",
    label: "AI & Technology",
    emoji: "🤖",
    query:
      "artificial intelligence AI LLM model release Anthropic OpenAI Google Nvidia breakthrough funding today",
    count: 4,
    includeDomains: [
      "techcrunch.com",
      "theverge.com",
      "wired.com",
      "venturebeat.com",
      "arstechnica.com",
      "reuters.com",
      "bloomberg.com",
      "technologyreview.com",
      "cnbc.com",
    ],
  },
  {
    category: "Regional (India)",
    label: "Regional (India)",
    emoji: "🇮🇳",
    query:
      "India national news politics central government parliament Supreme Court economy policy decisions today",
    count: 5,
    includeDomains: [
      "thehindu.com",
      "indianexpress.com",
      "hindustantimes.com",
      "livemint.com",
      "economictimes.indiatimes.com",
      "timesofindia.indiatimes.com",
      "ndtv.com",
      "reuters.com",
    ],
  },
];

export const BRIEFING_EXCLUDE_DOMAINS = [
  "youtube.com",
  "vimeo.com",
  "dailymotion.com",
  "tiktok.com",
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "reddit.com",
  "pinterest.com",
  "quora.com",
  "medium.com",
  "linkedin.com",
  "inshorts.com",
];

export const KNOWN_OUTLET_NAMES: Record<string, string> = {
  "qz.com": "Quartz",
  "globalbankingandfinance.com": "Global Banking & Finance",
  "timesofindia.indiatimes.com": "The Times of India",
  "economictimes.indiatimes.com": "The Economic Times",
  "thehindu.com": "The Hindu",
  "hindustantimes.com": "Hindustan Times",
  "indianexpress.com": "The Indian Express",
  "livemint.com": "Livemint",
  "reuters.com": "Reuters",
  "apnews.com": "AP News",
  "bloomberg.com": "Bloomberg",
  "techcrunch.com": "TechCrunch",
  "fortune.com": "Fortune",
  "aljazeera.com": "Al Jazeera",
  "cnn.com": "CNN",
  "bbc.com": "BBC",
  "ft.com": "Financial Times",
  "wsj.com": "The Wall Street Journal",
  "cnbc.com": "CNBC",
  "theverge.com": "The Verge",
  "wired.com": "Wired",
  "ndtv.com": "NDTV",
  "theguardian.com": "The Guardian",
  "technologyreview.com": "MIT Tech Review",
  "venturebeat.com": "VentureBeat",
  "arstechnica.com": "Ars Technica",
  "aa.com.tr": "Anadolu Agency",
  "csis.org": "CSIS",
  "atlanticcouncil.org": "Atlantic Council",
  "irangov.ir": "Iran Government",
  "gizmodo.com": "Gizmodo",
  "latimes.com": "Los Angeles Times",
  "kitco.com": "Kitco",
  "finance.yahoo.com": "Yahoo Finance",
};

/** Verify whether an item's published date is within the allowed recency window. */
export function isValidRecentArticle(publishedDate?: string | null, maxAgeHours = 26): boolean {
  if (!publishedDate) return false;
  const time = new Date(publishedDate).getTime();
  if (isNaN(time)) return false;
  const now = Date.now();
  const ageMs = now - time;
  return ageMs >= -4 * 3600 * 1000 && ageMs <= maxAgeHours * 3600 * 1000;
}

function isExcludedDomain(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return BRIEFING_EXCLUDE_DOMAINS.some(
      (d) => hostname === d || hostname.endsWith(`.${d}`)
    );
  } catch {
    return false;
  }
}

const GENERIC_PATH_SUFFIXES = [
  "/india-news",
  "/news",
  "/india",
  "/world",
  "/business",
  "/sports",
  "/tech",
  "/technology",
  "/section/india",
  "/news/india",
  "/columns",
] as const;

const LOW_QUALITY_TITLE_PATTERNS: readonly RegExp[] = [
  /^latest news today/i,
  /^breaking news/i,
  /latest news from india/i,
  /top news headlines/i,
  /news updates \| /i,
  /^the hindu:/i,
  /^hindustan times:/i,
  /^india news,\s*latest/i,
  /^the times of india:/i,
  /morning news brief/i,
  /school assembly/i,
  /^\w+ \d{1,2}, \d{4}: top news/i,
  /breaking news headlines/i,
  /today's breaking news/i,
  /all the latest news/i,
  /top stories/i,
  // Tutorials, explainers, and educational guides (not breaking news)
  /^(what|how|why)\s+(is|are|to|it works)\b/i,
  /\b(how it works and why it matters)\b/i,
  /^(a\s+)?(beginner's\s+)?guide to\b/i,
  /^everything you need to know about\b/i,
  /^explained:\s*/i,
  /\btutorial\b/i,
  // Static rankings and listicles
  /^largest \w+ in the world/i,
  /by nominal gdp/i,
  /^top \d+ (best|tools|ways|reasons|stocks|economies)\b/i,
  // Regulatory filings, SEC documents, and crypto/etf prospectus spam
  /\bForm\s+(S-1|10-K|10-Q|8-K|S-1\/A|6-K)\b/i,
  /\b(CANARY STAKED|ETF For:)\b/i,
  /\bSEC Filing\b/i,
  // Weekly quotes roundups, generic open mics, and retrospective blogs
  /\bquotes of the week\b/i,
  /\bopen mike\b/i,
  /\bpost \d{4} election reflections\b/i,
];

/** Returns true if a result title or url is non-news, explainer, video, or generic landing page. */
export function isLowQualityTitle(title: string, url?: string): boolean {
  const outletStripped = title.replace(/\s*\|\s*(the indian express|hindustan times|times of india|ndtv|livemint|the hindu|india today|news18)\s*$/i, "").trim();
  const trimmed = outletStripped || title.trim();
  if (trimmed.length < 20) return true;
  if (trimmed.includes("...") || trimmed.includes("…")) return true;

  const coreHeadline = trimmed.replace(/\s+[-|]\s+[^|-]+$/, "").trim();
  if (coreHeadline.split(/\s+/).length < 4) return true;

  // Video / audio / podcast formats (avoid dropping legitimate news containing "video model" or "speech")
  if (/(?:\b(?:video|watch|listen):|\b(?:podcast|episode)\b)/i.test(trimmed)) return true;

  // Live blogs & live coverage
  if (/\b(live\s*updates?|live\s*blog|live\s*coverage)\b/i.test(trimmed)) return true;

  // Formal press releases & official statements
  if (/\b(official\s+statement|press\s*release|imfc\s*statement)\b/i.test(trimmed)) return true;

  // Newsletters & UPSC study digests
  if (/\b(newsletter|upsc\s*digest|study\s*digest)\b/i.test(trimmed)) return true;

  // URL checks
  if (url) {
    const cleanUrl = url.toLowerCase();
    if (isExcludedDomain(url)) return true;
    let urlPath = cleanUrl.split("?")[0];
    try {
      urlPath = new URL(url).pathname.toLowerCase();
    } catch {
      // Keep string fallback if URL is relative or malformed
    }
    if (/(?:^|\/)(?:videos?|watch|podcasts?)(?:\/|$)/.test(urlPath)) return true;
    if (/\b(liveblog|live-updates?|live-news|live-coverage)\b/.test(cleanUrl)) return true;
    if (/(?:^|\/)(?:press-releases?)(?:\/|$)/.test(urlPath)) return true;
    if (/\b(newsletters?|upsc-)\b/.test(cleanUrl)) return true;

    const cleanPath = urlPath.replace(/\/+$/, "");
    if (GENERIC_PATH_SUFFIXES.some((suffix) => cleanPath.endsWith(suffix))) {
      return true;
    }
  }

  // Reject generic portal landing pages, header titles, and catch-all meta tags
  if (LOW_QUALITY_TITLE_PATTERNS.some((re) => re.test(trimmed) || re.test(coreHeadline))) {
    return true;
  }

  return false;
}

export function extractSourceFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (KNOWN_OUTLET_NAMES[host]) return KNOWN_OUTLET_NAMES[host];
    for (const [domain, name] of Object.entries(KNOWN_OUTLET_NAMES)) {
      if (host === domain || host.endsWith(`.${domain}`)) return name;
    }
    const mainPart = host.split(".")[0];
    return mainPart.charAt(0).toUpperCase() + mainPart.slice(1);
  } catch {
    return "News";
  }
}

export function extractSourceAndCleanHeadline(
  title: string,
  url?: string
): { headline: string; source: string } {
  let clean = title.trim();
  const delimiterMatch = clean.match(/\s+[-|–—]\s+([^-|–—]+)$/);
  let source = "";
  if (delimiterMatch) {
    source = delimiterMatch[1].trim();
    clean = clean.slice(0, delimiterMatch.index).trim();
  }

  if (!source && url) {
    source = extractSourceFromUrl(url);
  }
  if (!source) {
    source = "News";
  }
  return { headline: clean, source };
}

const ABBREVIATION_SENTINEL = "\u0001";

function protectAbbreviations(text: string): string {
  return text
    // Multi-letter acronyms like U.S., U.K., E.U., U.A.E.
    .replace(/\b([A-Z])\.([A-Z])\.(?:([A-Z])\.)?/g, (_, a, b, c) =>
      c ? `${a}${ABBREVIATION_SENTINEL}${b}${ABBREVIATION_SENTINEL}${c}${ABBREVIATION_SENTINEL}` : `${a}${ABBREVIATION_SENTINEL}${b}${ABBREVIATION_SENTINEL}`
    )
    // Common titles, months, and abbreviations before capitalized words
    .replace(
      /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|Vs|Jan|Feb|Mar|Apr|Aug|Sept|Oct|Nov|Dec|Rs|Inc|Ltd|Corp|Co)\./g,
      `$1${ABBREVIATION_SENTINEL}`
    );
}

function restoreAbbreviations(text: string): string {
  return text.replaceAll(ABBREVIATION_SENTINEL, ".");
}

const TRAILING_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "of", "in", "to", "for", "with", "on", "at", "as", "by", "from", "that", "which",
]);

export function buildWhyItMatters(content?: string, headline?: string): string {
  if (!content || !content.trim()) return "";
  let text = content.replace(/[\r\n]+/g, " ").trim();
  text = text.replace(/^(?:(?:published on|updated on|photo:)\s*[^.!?\n]{0,60}[:–—-]\s*|by\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s*[:–—]\s*)/i, "");

  // Strip pipe-delimited markdown table runs (e.g. "| Date | Region | ... | ---|")
  text = text.replace(/(?:\|[^|]*){2,}\|/g, " ").replace(/\|/g, " ");

  // Strip leading markdown headers (#, ##, ###), blockquotes (>), or list bullets (-, *, •)
  text = text.replace(/^[#>*•\-–—\s\d.]+/g, "").trim();

  // Strip tag clouds (e.g. "Transformation,11,Diplomacy,15,Diplomatic Row,6...")
  text = text.replace(/(?:[A-Za-z0-9\s&/'-]+,\s*\d+,\s*){2,}[A-Za-z0-9\s&/'-]+,\s*\d+/g, "");

  // Strip common CMS navigation, editorial notices, app promos, and subscription prompts
  text = text.replace(
    /(?:skip to (?:content|main)[^.]*[.?!]?|categories:\s*open mike[^.]*[.?!]?|written by:\s*notices[^.]*[.?!]?|become a member[^.]*[.?!]?|subscribe to your choice[^.]*[.?!]?|sign up for free[^.]*[.?!]?|for the best experience use[^.]*(?:app|smartphone)[.?!]?|short\s*\/\s*\d{1,2}:\d{2}\s*(?:am|pm)\s+on\s+[^.]*[.?!]?|#\s*open mike\b[^.]*[.?!]?)/gi,
    ""
  );

  // Strip markdown images and inline link brackets: ![...](...) or [text](url) or Image 7 Image 8
  text = text.replace(/!\[.*?\]\(.*?\)/g, "");
  text = text.replace(/\[(.*?)\]\(.*?\)/g, "$1");
  text = text.replace(/Image \d+\s*(Image \d+\s*)*/gi, "");

  // Replace bracketed ellipses [...] or […] with ...
  text = text.replace(/\[\s*(?:\.{3}|…)\s*\]/g, "...");

  // Strip remaining markdown formatting characters that can break Telegram entity parsing
  text = text.replace(/[[\]*`_~#]/g, "");

  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";

  // Split into candidate sentences while preserving abbreviations like "U.S." or "Dr."
  const protectedText = protectAbbreviations(text);
  const rawSentences = protectedText
    .split(/(?<=[.?!])\s+(?=[A-Z0-9])/g)
    .map((s) =>
      restoreAbbreviations(s)
        .replace(/^[#>*•\-–—\s\d.]+/g, "")
        // Strip newsroom datelines like "OTTAWA—" or "NEW DELHI (Reuters) —"
        .replace(/^[A-Z]{2,}(?:\s+[A-Z]{2,})*(?:\s*\([^)]+\))?\s*[—–:-]\s*/, "")
        .trim()
    )
    .filter((s) => s.length > 0);

  let bestSentence = "";
  for (const cleanS of rawSentences) {
    const words = cleanS.split(/\s+/).filter(Boolean);
    // Ignore fragments like "2.", "U.S.", or "- NPT member"
    if (words.length < 4) continue;

    // Ignore sentence if it merely repeats the headline
    if (headline && areHeadlinesSimilar(headline, cleanS)) {
      continue;
    }

    bestSentence = cleanS;
    break;
  }

  if (!bestSentence) return "";

  const words = bestSentence.split(/\s+/).filter(Boolean);
  if (words.length > 25) {
    const trimmed = words.slice(0, 25);
    while (trimmed.length > 15 && TRAILING_STOPWORDS.has(trimmed[trimmed.length - 1].toLowerCase().replace(/[,;:]$/, ""))) {
      trimmed.pop();
    }
    return trimmed.join(" ").replace(/[,;:]+$/, "") + "...";
  }
  return bestSentence;
}

export function isAnalysisStory(title: string, content?: string): boolean {
  if (/\b\[analysis\]\b/i.test(title)) return true;
  if (/^(opinion|editorial|analysis|op-ed|perspective):/i.test(title)) return true;
  if (content && /^(in an analysis|opinion:|editorial:)/i.test(content.trim())) return true;
  return false;
}

export function extractAnalysisAndAuthor(
  title: string,
  content?: string
): { isAnalysis: boolean; label: string } {
  // Check for pre-existing tag in title
  const existingTag = title.match(/\[Analysis(?:,\s*opinion by\s+([^\]]+))?\]/i);
  if (existingTag) {
    const author = existingTag[1]?.trim();
    return {
      isAnalysis: true,
      label: author ? `[Analysis, opinion by ${author}] ` : `[Analysis] `,
    };
  }

  const isAnalysis = isAnalysisStory(title, content);
  if (!isAnalysis) return { isAnalysis: false, label: "" };

  const authorMatch =
    title.match(/\b(?:opinion|analysis|column)\s+by\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/i) ||
    title.match(/\bby\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/i) ||
    (content && content.match(/\b(?:opinion|column|analysis)\s+by\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/i));

  if (authorMatch) {
    const author = authorMatch[1].trim();
    return { isAnalysis: true, label: `[Analysis, opinion by ${author}] ` };
  }

  return { isAnalysis: true, label: `[Analysis] ` };
}

const TAVILY_BRIEFING_TIMEOUT_MS = 15_000;
const _tzDateFormatters = new Map<string, Intl.DateTimeFormat>();
const _tzTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getTzFormatters(timezone: string): {
  dateFmt: Intl.DateTimeFormat;
  timeFmt: Intl.DateTimeFormat;
} {
  let dateFmt = _tzDateFormatters.get(timezone);
  let timeFmt = _tzTimeFormatters.get(timezone);
  if (!dateFmt || !timeFmt) {
    dateFmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    timeFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
    if (_tzDateFormatters.size >= 32) {
      const oldest = _tzDateFormatters.keys().next().value;
      if (oldest !== undefined) {
        _tzDateFormatters.delete(oldest);
        _tzTimeFormatters.delete(oldest);
      }
    }
    _tzDateFormatters.set(timezone, dateFmt);
    _tzTimeFormatters.set(timezone, timeFmt);
  }
  return { dateFmt, timeFmt };
}

export function formatToOwnerTime(
  dateStr?: string | null,
  timezone = "Asia/Kolkata",
  options?: { compact?: boolean }
): { formatted: string; isOlderThan24h: boolean } {
  if (!dateStr) return { formatted: "", isOlderThan24h: false };
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return { formatted: "", isOlderThan24h: false };

  const isOlderThan24h = Date.now() - date.getTime() > 24 * 3600 * 1000;

  let safeTz = timezone || "Asia/Kolkata";
  let formatters: { dateFmt: Intl.DateTimeFormat; timeFmt: Intl.DateTimeFormat };
  try {
    formatters = getTzFormatters(safeTz);
  } catch {
    safeTz = "Asia/Kolkata";
    formatters = getTzFormatters(safeTz);
  }

  let day = "";
  let month = "";
  let year = "";
  for (const part of formatters.dateFmt.formatToParts(date)) {
    if (part.type === "day") day = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "year") year = part.value;
  }
  const time = formatters.timeFmt.format(date);
  const tzLabel = safeTz === "Asia/Kolkata" ? "IST" : safeTz;

  const formatted = options?.compact
    ? `${day} ${month}, ${time}`
    : `${day} ${month} ${year}, ${time} ${tzLabel}`;

  return {
    formatted,
    isOlderThan24h,
  };
}

export function formatToIST(
  dateStr?: string | null,
  options?: { compact?: boolean }
): { formatted: string; isOlderThan24h: boolean } {
  return formatToOwnerTime(dateStr, "Asia/Kolkata", options);
}

const HEADLINE_STOPWORDS = new Set([
  "about", "after", "against", "amid", "between", "could", "during", "from",
  "have", "here", "into", "mean", "more", "near", "news", "next", "other",
  "over", "post", "report", "reports", "said", "says", "should", "than",
  "that", "their", "they", "this", "under", "until", "were", "what", "will",
  "with", "would",
]);

function normalizeHeadlineToken(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 6 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 5 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("s")) return word.slice(0, -1);
  if (word === "redrawn") return "redraw";
  return word;
}

function getHeadlineKeywords(str: string): Set<string> {
  const words = str
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/);
  const result = new Set<string>();
  for (const w of words) {
    if (w.length > 3 && !HEADLINE_STOPWORDS.has(w)) {
      const normalized = normalizeHeadlineToken(w);
      if (normalized.length > 3) {
        result.add(normalized);
      }
    }
  }
  return result;
}

function areKeywordSetsSimilar(set1: Set<string>, set2: Set<string>): boolean {
  if (set1.size === 0 || set2.size === 0) return false;

  let common = 0;
  const [smaller, larger] = set1.size <= set2.size ? [set1, set2] : [set2, set1];
  for (const w of smaller) {
    if (larger.has(w)) common++;
  }
  if (common < 2) return false;
  const overlap = common / smaller.size;
  if (common >= 3) {
    return overlap >= 0.4;
  }
  return overlap >= 0.55;
}

/** Check if two headlines represent the exact same story from different syndicates */
export function areHeadlinesSimilar(h1: string, h2: string): boolean {
  return areKeywordSetsSimilar(getHeadlineKeywords(h1), getHeadlineKeywords(h2));
}

export interface TavilyRawResult {
  title?: string;
  url?: string;
  content?: string;
  published_date?: string;
  score?: number;
}

export interface ProcessedStory {
  headline: string;
  source: string;
  url: string;
  publishedDate?: string;
  istFormatted: string;
  isOlderThan24h: boolean;
  whyItMatters: string;
  isAnalysis: boolean;
  analysisLabel?: string;
  score: number;
}

interface TavilyQueryOutcome {
  results: TavilyRawResult[];
  status: "ok" | "quota_exceeded" | "error";
}

async function queryTavilyCategoryWithStatus(
  apiKey: string,
  query: string,
  days: number,
  includeDomains?: string[]
): Promise<TavilyQueryOutcome> {
  try {
    const usageCheck = await checkAndIncrementUsage("tavily");
    if (!usageCheck.allowed) {
      console.warn("[scheduler:briefing] Daily Tavily call cap reached. Skipping category search:", usageCheck.error);
      return { results: [], status: "quota_exceeded" };
    }

    const payload: Record<string, any> = {
      query,
      topic: "news",
      days,
      max_results: 12,
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
      exclude_domains: BRIEFING_EXCLUDE_DOMAINS,
    };

    if (includeDomains && includeDomains.length > 0) {
      payload.include_domains = includeDomains;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Tavily briefing query timed out after ${TAVILY_BRIEFING_TIMEOUT_MS / 1000}s`));
    }, TAVILY_BRIEFING_TIMEOUT_MS);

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
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      console.warn(
        `[scheduler:briefing] Tavily search responded with status ${response.status} ${response.statusText}`
      );
      return { results: [], status: "error" };
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      console.warn("[scheduler:briefing] Failed to parse Tavily search JSON response");
      return { results: [], status: "error" };
    }
    return {
      results: Array.isArray(data?.results) ? data.results : [],
      status: "ok",
    };
  } catch (err) {
    console.warn("[scheduler:briefing] Failed to fetch query bullets from Tavily:", err);
    return { results: [], status: "error" };
  }
}

export async function queryTavilyCategory(
  apiKey: string,
  query: string,
  days: number,
  includeDomains?: string[]
): Promise<TavilyRawResult[]> {
  const outcome = await queryTavilyCategoryWithStatus(apiKey, query, days, includeDomains);
  return outcome.results;
}

async function fetchCategoryCandidates(
  apiKey: string,
  category: BriefingCategory,
  ownerTimezone = "Asia/Kolkata"
): Promise<{ stories: ProcessedStory[]; status: "ok" | "quota_exceeded" | "error" }> {
  const query = category.query ?? "";
  if (!query) return { stories: [], status: "ok" };

  const seenKeywordSets: Set<string>[] = [];

  const processCandidates = (
    rawResults: TavilyRawResult[],
    allowedHours: number
  ): ProcessedStory[] => {
    const valid: ProcessedStory[] = [];
    for (const r of rawResults) {
      if (!r.title || !r.url) continue;
      if (!isValidRecentArticle(r.published_date, allowedHours)) continue;
      if (isLowQualityTitle(r.title, r.url)) continue;

      const { headline, source } = extractSourceAndCleanHeadline(r.title, r.url);
      const keywords = getHeadlineKeywords(headline);
      const isDuplicate = seenKeywordSets.some((seen) => areKeywordSetsSimilar(seen, keywords));
      if (isDuplicate) continue;

      seenKeywordSets.push(keywords);

      const whyItMatters = buildWhyItMatters(r.content, headline);
      const { isAnalysis, label: analysisLabel } = extractAnalysisAndAuthor(r.title, r.content);
      const { formatted: istFormatted, isOlderThan24h } = formatToOwnerTime(
        r.published_date,
        ownerTimezone,
        { compact: true }
      );

      valid.push({
        headline,
        source,
        url: r.url,
        publishedDate: r.published_date,
        istFormatted,
        isOlderThan24h,
        whyItMatters,
        isAnalysis,
        analysisLabel,
        score: r.score ?? 0.8,
      });
    }
    return valid;
  };

  // 1. Initial query with days = 1 (24h)
  const initialOutcome = await queryTavilyCategoryWithStatus(apiKey, query, 1, category.includeDomains);
  if (initialOutcome.status !== "ok") {
    return { stories: [], status: initialOutcome.status };
  }
  const stories = processCandidates(initialOutcome.results, 26);

  // 2. Fallback retry with days = 2 only when initial query succeeded with fewer than 2 results
  let status: "ok" | "quota_exceeded" | "error" = "ok";
  if (stories.length < 2) {
    const fallbackOutcome = await queryTavilyCategoryWithStatus(apiKey, query, 2, category.includeDomains);
    if (fallbackOutcome.status === "ok") {
      const fallbackStories = processCandidates(fallbackOutcome.results, 50);
      stories.push(...fallbackStories);
    } else if (stories.length === 0) {
      status = fallbackOutcome.status;
    }
  }

  stories.sort((a, b) => b.score - a.score);
  return { stories, status };
}

function stripTelegramMarkdownChars(value: string): string {
  return value.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
}

function formatCategoryStories(
  stories: ProcessedStory[],
  category: BriefingCategory,
  globalSeenKeywordSets?: Set<string>[]
): string {
  const uniqueStories = globalSeenKeywordSets
    ? stories.filter((item) => {
        const kw = getHeadlineKeywords(item.headline);
        return !globalSeenKeywordSets.some((seen) => areKeywordSetsSimilar(seen, kw));
      })
    : stories;

  if (uniqueStories.length === 0) {
    return "Nothing significant today.";
  }

  // Select up to target count (e.g. 5 for International & Regional, 4 for AI)
  const targetCount = category.count ?? 4;
  const selected = uniqueStories.slice(0, targetCount);

  if (globalSeenKeywordSets) {
    for (const item of selected) {
      globalSeenKeywordSets.push(getHeadlineKeywords(item.headline));
    }
  }

  // Enforce max 1 [Analysis] item per category
  let analysisCount = 0;
  const bullets: string[] = [];

  for (const item of selected) {
    let headlinePrefix = "";
    if (item.isAnalysis) {
      if (analysisCount === 0) {
        headlinePrefix = item.analysisLabel ?? "[Analysis] ";
        analysisCount++;
      }
    }
    const safePrefix = headlinePrefix ? `${stripTelegramMarkdownChars(headlinePrefix)} ` : "";
    const cleanHeadline = stripTelegramMarkdownChars(
      item.headline.replace(/^\[Analysis(?:,[^\]]+)?\]\s*/i, "")
    );
    const safeSource = stripTelegramMarkdownChars(item.source);
    const tagOlderThan24h = item.isOlderThan24h ? " (older than 24h)" : "";
    const datePart = item.istFormatted ? ` - ${item.istFormatted}${tagOlderThan24h}` : "";
    const line1 = `• ${safePrefix}${cleanHeadline} - ${safeSource}${datePart}`;
    const line2 = item.whyItMatters ? `  Explanation: ${item.whyItMatters}` : "";

    // Keep URL and metadata logged for verification
    console.log(`[briefing:verified] ${cleanHeadline} | ${item.url} | ${item.publishedDate}`);

    bullets.push(line2 ? `${line1}\n${line2}` : line1);
  }

  return bullets.join("\n\n");
}

export async function fetchCategoryNews(
  apiKey: string,
  category: BriefingCategory,
  ownerTimezone = "Asia/Kolkata"
): Promise<string> {
  const { stories } = await fetchCategoryCandidates(apiKey, category, ownerTimezone);
  return formatCategoryStories(stories, category);
}

export async function fetchBriefingSnapshot(ownerTimezone: string): Promise<string | null> {
  const { TAVILY_API_KEY } = env();
  if (!TAVILY_API_KEY || TAVILY_API_KEY === "mock_tavily_key") {
    return null;
  }

  const results = await Promise.allSettled(
    BRIEFING_CATEGORIES.map((cat) => fetchCategoryCandidates(TAVILY_API_KEY, cat, ownerTimezone))
  );

  const globalSeenKeywordSets: Set<string>[] = [];
  const sections: string[] = [];
  let sawQuotaExceeded = false;
  let sawError = false;

  for (let i = 0; i < BRIEFING_CATEGORIES.length; i++) {
    const cat = BRIEFING_CATEGORIES[i];
    const result = results[i];
    if (result.status !== "fulfilled") {
      sawError = true;
      continue;
    }
    if (result.value.status === "quota_exceeded") sawQuotaExceeded = true;
    else if (result.value.status === "error") sawError = true;

    const bullets = formatCategoryStories(result.value.stories, cat, globalSeenKeywordSets);
    if (bullets && bullets !== "Nothing significant today.") {
      sections.push(`${cat.emoji} **${cat.label ?? cat.category}**\n${bullets}`);
    }
  }

  if (sections.length > 0) {
    if (sawQuotaExceeded) {
      sections.push("_Note: Some categories skipped because the daily search quota was reached._");
    } else if (sawError) {
      sections.push("_Note: Some news categories were temporarily unavailable._");
    }
    return sections.join("\n\n");
  }

  if (sawQuotaExceeded) {
    return "_Live news briefing unavailable today: daily search quota reached._";
  }
  if (sawError) {
    return "_Live news briefing temporarily unavailable due to a search provider error._";
  }
  return null;
}

// ─── Daily Briefing Settings Action ──────────────────────────────────────────

export async function updateBriefingTimeAction(
  rawTime: string,
  userId: number = env().TELEGRAM_ALLOWED_USER_ID,
  store: DataStore = getDataStore()
): Promise<{ success: boolean; time: string }> {
  const normalizedTime = parseTimeString(rawTime);
  const { USER_NAME, USER_TIMEZONE } = env();

  // Preserve existing customized profile name/timezone instead of clobbering with .env defaults
  const existing = await store.getUserProfile(userId).catch(() => null);
  await store.upsertUserProfile({
    id: userId,
    name: existing?.name ?? USER_NAME,
    timezone: existing?.timezone ?? USER_TIMEZONE,
    briefing_time: normalizedTime,
  });

  return { success: true, time: normalizedTime };
}
