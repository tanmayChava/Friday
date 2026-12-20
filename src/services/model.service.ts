import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { DEFAULT_GEMINI_MODEL, DEFAULT_GROQ_MODEL, DEFAULT_OPENAI_MODEL, env } from "../config/env.js";

const RETIRED_GEMINI_MODELS = new Set([
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
]);

export interface FallbackModelDescriptor {
  provider: string;
  modelName: string;
  model: LanguageModel;
}

/**
 * Resolves the configured Gemini model while keeping deployments alive when
 * an old environment variable still names a shut-down 2.0 model.
 */
export function resolveGeminiModel(configuredModel?: string): string {
  const model = configuredModel?.trim() || DEFAULT_GEMINI_MODEL;

  if (RETIRED_GEMINI_MODELS.has(model)) {
    console.warn(
      `[model] ${model} is retired; using ${DEFAULT_GEMINI_MODEL}. Update GEMINI_MODEL in the deployment environment.`
    );
    return DEFAULT_GEMINI_MODEL;
  }

  return model;
}

/**
 * Resolves the effective active provider taking configured API keys into account.
 * If Groq or OpenAI is configured as default without its API key, getModel() falls back to Gemini.
 */
export function getEffectiveProvider(
  providerOverride?: "gemini" | "groq" | "openai"
): "gemini" | "groq" | "openai" {
  const { DEFAULT_LLM_PROVIDER, GROQ_API_KEY, OPENAI_API_KEY } = env();
  const provider = providerOverride ?? DEFAULT_LLM_PROVIDER;

  if (provider === "groq" && GROQ_API_KEY) return "groq";
  if (provider === "openai" && OPENAI_API_KEY) return "openai";
  return "gemini";
}

/**
 * Returns the active model name for the effective (or overridden) provider.
 */
export function getConfiguredModelName(providerOverride?: "gemini" | "groq" | "openai"): string {
  const {
    GEMINI_MODEL,
    GROQ_MODEL,
    OPENAI_MODEL,
  } = env();
  const provider = getEffectiveProvider(providerOverride);

  if (provider === "groq") {
    return GROQ_MODEL || DEFAULT_GROQ_MODEL;
  }
  if (provider === "openai") {
    return OPENAI_MODEL || DEFAULT_OPENAI_MODEL;
  }
  return resolveGeminiModel(GEMINI_MODEL);
}

export function getModel(providerOverride?: "gemini" | "groq" | "openai"): LanguageModel {
  const {
    GEMINI_API_KEY,
    OPENAI_API_KEY,
    GROQ_API_KEY,
  } = env();
  const provider = getEffectiveProvider(providerOverride);

  if (provider === "groq" && GROQ_API_KEY) {
    const groq = createOpenAI({
      baseURL: "https://api.groq.com/openai/v1",
      apiKey: GROQ_API_KEY,
    });
    return groq(getConfiguredModelName("groq"));
  }

  if (provider === "openai" && OPENAI_API_KEY) {
    const openai = createOpenAI({ apiKey: OPENAI_API_KEY });
    return openai(getConfiguredModelName("openai"));
  }

  const google = createGoogleGenerativeAI({ apiKey: GEMINI_API_KEY });
  return google(getConfiguredModelName("gemini"));
}

/**
 * Returns available fallback models in priority order:
 * - Gemini (if not primary and GEMINI_API_KEY is configured)
 * - Groq (llama-3.3-70b-versatile, if not primary and GROQ_API_KEY is configured)
 * - OpenAI (gpt-4o, if not primary and OPENAI_API_KEY is configured)
 */
export function getFallbackChain(primaryProvider?: string): FallbackModelDescriptor[] {
  const {
    GEMINI_API_KEY,
    GEMINI_MODEL,
    OPENAI_API_KEY,
    OPENAI_MODEL,
    GROQ_API_KEY,
    GROQ_MODEL,
  } = env();
  const primary = (primaryProvider ?? getEffectiveProvider()).toLowerCase();
  const fallbacks: FallbackModelDescriptor[] = [];

  // Gemini (if key present and not primary)
  if (primary !== "gemini" && GEMINI_API_KEY) {
    const google = createGoogleGenerativeAI({ apiKey: GEMINI_API_KEY });
    const modelName = resolveGeminiModel(GEMINI_MODEL);
    fallbacks.push({
      provider: "Gemini",
      modelName,
      model: google(modelName),
    });
  }

  // Groq (if key present and not primary)
  if (primary !== "groq" && GROQ_API_KEY) {
    const groq = createOpenAI({
      baseURL: "https://api.groq.com/openai/v1",
      apiKey: GROQ_API_KEY,
    });
    fallbacks.push({
      provider: "Groq",
      modelName: GROQ_MODEL || DEFAULT_GROQ_MODEL,
      model: groq(GROQ_MODEL || DEFAULT_GROQ_MODEL),
    });
  }

  // OpenAI (if key present and not primary)
  if (primary !== "openai" && OPENAI_API_KEY) {
    const openai = createOpenAI({ apiKey: OPENAI_API_KEY });
    const modelName = OPENAI_MODEL || DEFAULT_OPENAI_MODEL;
    fallbacks.push({
      provider: "OpenAI",
      modelName,
      model: openai(modelName),
    });
  }

  return fallbacks;
}

/**
 * Classifies whether an LLM error represents a transient outage or quota issue
 * that warrants attempting failover to a secondary provider.
 */
export function isRetriableModelError(error: unknown): boolean {
  if (!error) return false;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  const errMsg = rawMessage.toLowerCase();

  // Check structured HTTP status codes first (401/403/404 are intentionally non-retriable)
  if (typeof error === "object" && error !== null) {
    const errObj = error as { status?: unknown; statusCode?: unknown };
    const rawStatus = errObj.status ?? errObj.statusCode;
    const status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus);
    if (status === 402 || status === 429 || (status >= 500 && status <= 504)) {
      return true;
    }
    if (status === 401 || status === 403 || status === 404) {
      return false;
    }
  }

  // Word-bounded HTTP status codes (avoids matching IDs/counts like "1500" or "4290")
  if (/\b(?:402|429|500|502|503|504)\b/.test(errMsg)) {
    return true;
  }

  // Error messages associated with rate limits, billing, outages, timeouts, or regional blocks
  if (
    errMsg.includes("rate limit") ||
    errMsg.includes("resource exhausted") ||
    errMsg.includes("quota") ||
    errMsg.includes("overloaded") ||
    errMsg.includes("billing") ||
    errMsg.includes("insufficient_quota") ||
    errMsg.includes("credit") ||
    errMsg.includes("service unavailable") ||
    errMsg.includes("bad gateway") ||
    errMsg.includes("gateway timeout") ||
    errMsg.includes("fetch failed") ||
    errMsg.includes("etimedout") ||
    errMsg.includes("econnreset") ||
    errMsg.includes("enotfound") ||
    errMsg.includes("abort") ||
    errMsg.includes("timed out") ||
    errMsg.includes("user location is not supported")
  ) {
    return true;
  }

  return false;
}
