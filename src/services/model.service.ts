import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { DEFAULT_GEMINI_MODEL, DEFAULT_GROQ_MODEL, DEFAULT_OPENAI_MODEL, env } from "../config/env.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";
import { sendCriticalAlert } from "./alert.service.js";
import { logger } from "../utils/logger.js";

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
 * Returns the configured model name for an explicit provider without checking API key availability.
 */
export function getModelNameForProvider(provider: "gemini" | "groq" | "openai"): string {
  const { GEMINI_MODEL, GROQ_MODEL, OPENAI_MODEL } = env();
  if (provider === "groq") return GROQ_MODEL || DEFAULT_GROQ_MODEL;
  if (provider === "openai") return OPENAI_MODEL || DEFAULT_OPENAI_MODEL;
  return resolveGeminiModel(GEMINI_MODEL);
}

/**
 * Returns the active model name for the effective (or overridden) provider.
 */
export function getConfiguredModelName(providerOverride?: "gemini" | "groq" | "openai"): string {
  return getModelNameForProvider(getEffectiveProvider(providerOverride));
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

// ─── Deep Model Runner (Deadline, Abort, Quota, Failover & Alerts) ───────────

export interface ModelAttemptContext {
  provider: string;
  modelName: string;
  isFallback: boolean;
  abortSignal: AbortSignal;
  remainingMs: number;
}

export interface RunWithModelFailoverOptions<T = unknown> {
  /** Optional injected primary model (defaults to getModel()). */
  model?: LanguageModel;
  /** Optional fallback chain. When `model` is injected without `fallbacks`, defaults to `[]`. */
  fallbacks?: FallbackModelDescriptor[];
  /** Shared deadline budget across primary + fallback attempts. */
  timeoutMs?: number;
  /** Quota reserve passed to checkAndIncrementUsage("llm", { reserve }). */
  quotaReserve?: number;
  /** Set true only when caller already consumed the initial quota check for the first attempt. */
  skipInitialQuotaCheck?: boolean;
  /** Emit critical `all_models_down` alert when all retriable candidates fail. */
  alertOnAllDown?: boolean;
  /** Optional override for primary provider label in logs. */
  primaryProvider?: string;
  /** Optional override for primary model label in logs. */
  primaryModelName?: string;
  /** Optional predicate for failover eligibility (defaults to isRetriableModelError). */
  isRetriable?: (error: unknown) => boolean;
  /** Emit structured completion/failover logs (defaults to false for lightweight callers). */
  logLifecycle?: boolean;
  /** Optional extractor for token usage included in structured completion logs. */
  extractTokensUsed?: (value: T) => number | undefined;
}

export type ModelRunResult<T> =
  | {
      ok: true;
      value: T;
      provider: string;
      modelName: string;
      isFallback: boolean;
      fallbackReason?: string;
    }
  | {
      ok: false;
      reason: "quota_exceeded";
      message: string;
      attempted: string[];
    }
  | {
      ok: false;
      reason: "failed";
      error: unknown;
      attempted: string[];
      isRetriable: boolean;
    };

/**
 * Executes an LLM operation across primary and fallback model adapters under a
 * single shared deadline budget, consistent per-attempt quota gating, abort
 * cleanup, failover logging, and optional outage alerting.
 */
export async function runWithModelFailover<T>(
  run: (model: LanguageModel, ctx: ModelAttemptContext) => Promise<T>,
  options: RunWithModelFailoverOptions<T> = {}
): Promise<ModelRunResult<T>> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  const isRetriable = options.isRetriable ?? isRetriableModelError;
  const hasInjectedModel = Boolean(options.model);
  const effectivePrimary = getEffectiveProvider();
  const primaryProvider = options.primaryProvider ?? effectivePrimary;
  const primaryModelName =
    options.primaryModelName ?? getConfiguredModelName(effectivePrimary);
  const primaryModel = options.model ?? getModel();
  const fallbacks =
    options.fallbacks ?? (hasInjectedModel ? [] : getFallbackChain(effectivePrimary));

  const candidates: Array<{
    provider: string;
    modelName: string;
    model: LanguageModel;
    isFallback: boolean;
  }> = [
    {
      provider: primaryProvider,
      modelName: primaryModelName,
      model: primaryModel,
      isFallback: false,
    },
    ...fallbacks.map((f) => ({
      provider: f.provider,
      modelName: f.modelName,
      model: f.model,
      isFallback: true,
    })),
  ];

  const turnDeadline = Date.now() + timeoutMs;
  const attempted: string[] = [];
  let primaryReason: string | undefined;
  let lastError: unknown;
  let lastWasRetriable = false;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const remainingMs = turnDeadline - Date.now();
    if (remainingMs <= (i === 0 ? 0 : 1_000)) {
      if (options.logLifecycle) {
        logger.warn("model_failover_budget_exhausted", {
          skippedProvider: candidate.provider,
        });
      }
      if (i === 0) {
        lastError = new Error(`LLM turn budget timed out after ${timeoutMs / 1000}s`);
        lastWasRetriable = true;
      }
      break;
    }

    const shouldCheckQuota = !(i === 0 && options.skipInitialQuotaCheck);
    if (shouldCheckQuota) {
      const usageCheck = await checkAndIncrementUsage(
        "llm",
        options.quotaReserve !== undefined ? { reserve: options.quotaReserve } : undefined
      );
      if (!usageCheck.allowed) {
        const message =
          usageCheck.error ??
          `Daily LLM call limit reached${i > 0 ? " during retry" : ""}.`;
        return { ok: false, reason: "quota_exceeded", message, attempted };
      }
    }

    if (candidate.isFallback && options.logLifecycle) {
      logger.info("model_fallback_attempt", {
        provider: candidate.provider,
        model: candidate.modelName,
      });
    }

    attempted.push(candidate.provider);
    const attemptStart = Date.now();
    const abortController = new AbortController();
    const timer = setTimeout(() => {
      abortController.abort(
        new Error(`LLM response timed out after ${Math.round(remainingMs / 1000)}s`)
      );
    }, remainingMs);

    try {
      const value = await run(candidate.model, {
        provider: candidate.provider,
        modelName: candidate.modelName,
        isFallback: candidate.isFallback,
        abortSignal: abortController.signal,
        remainingMs,
      });

      if (options.logLifecycle) {
        const tokensUsed = options.extractTokensUsed?.(value);
        logger.info("llm_request_completed", {
          provider: candidate.provider,
          model: candidate.modelName,
          ...(tokensUsed !== undefined ? { tokensUsed } : {}),
          durationMs: Date.now() - attemptStart,
          isFallback: candidate.isFallback,
          ...(candidate.isFallback && primaryReason ? { fallbackReason: primaryReason } : {}),
        });
      }

      return {
        ok: true,
        value,
        provider: candidate.provider,
        modelName: candidate.modelName,
        isFallback: candidate.isFallback,
        fallbackReason: candidate.isFallback ? primaryReason : undefined,
      };
    } catch (err) {
      lastError = err;
      lastWasRetriable = isRetriable(err);
      const errMsg = err instanceof Error ? err.message : String(err);

      if (i === 0) {
        primaryReason = errMsg;
        if (fallbacks.length > 0 && lastWasRetriable && options.logLifecycle) {
          logger.warn("model_failover", {
            fromProvider: candidate.provider,
            fromModel: candidate.modelName,
            reason: primaryReason,
          });
        }
      } else if (options.logLifecycle) {
        logger.warn("model_fallback_failed", {
          provider: candidate.provider,
          model: candidate.modelName,
          error: errMsg,
        });
      }

      if (!lastWasRetriable) {
        if (options.logLifecycle) {
          logger.error("llm_request_failed", {
            provider: candidate.provider,
            model: candidate.modelName,
            error: errMsg,
          });
        }
        return {
          ok: false,
          reason: "failed",
          error: err,
          attempted,
          isRetriable: false,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (options.alertOnAllDown && lastWasRetriable && attempted.length > 0) {
    if (options.logLifecycle) {
      logger.error("all_models_down", {
        error: lastError instanceof Error ? lastError.message : String(lastError),
        attempted,
      });
    }
    await sendCriticalAlert("all_models_down", lastError, {
      attempted,
      ...(attempted.length === 1 ? { model: primaryModelName } : {}),
    });
  }

  return {
    ok: false,
    reason: "failed",
    error: lastError,
    attempted,
    isRetriable: lastWasRetriable,
  };
}
