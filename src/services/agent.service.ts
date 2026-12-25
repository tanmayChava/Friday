import { generateText, type LanguageModel } from "ai";
import { env } from "../config/env.js";
import { buildSystemPrompt } from "../config/persona.js";
import { getDataStore } from "../db/datastore-provider.js";
import type { DataStore } from "../db/datastore.js";
import { formatMemoryLines } from "./memory.service.js";
import { recallMemoriesAction } from "../actions/actions.js";
import { createTools, createSimplifiedTools } from "../tools/registry.js";
import {
  getModel,
  getEffectiveProvider,
  resolveGeminiModel,
  getConfiguredModelName,
  getModelNameForProvider,
  getFallbackChain,
  isRetriableModelError,
  runWithModelFailover,
  type FallbackModelDescriptor,
} from "./model.service.js";
import { maybeAutoTitleSession } from "./session.service.js";
import { logger } from "../utils/logger.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";
import type { NotificationDispatcher, ProactiveScheduler } from "./scheduler.service.js";

const DEFAULT_TIMEOUT_MS = 48_000;
const DEFAULT_MAX_STEPS = 10;
const TRIVIAL_GREETING_RE = /^(hi|hey|hello|yo|ok|okay|thanks|thank you|thx|gm|gn|bye|cool|nice|got it)[!.?\s]*$/i;

export { getModel, resolveGeminiModel, getFallbackChain, isRetriableModelError, type FallbackModelDescriptor };

/**
 * Strips delimiter breakout tags from user-provided content before prompt interpolation.
 * Loops until fixed point so nested tags cannot reconstruct a delimiter.
 */
export function sanitizeUserContent(content: string): string {
  let current = content;
  const tagRegex = /<\s*\/?\s*user_message(?:\s+[^>]*)?>/gi;
  while (true) {
    const next = current.replace(tagRegex, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

export interface AssistantEngineOptions {
  store?: DataStore;
  model?: LanguageModel;
  fallbacks?: FallbackModelDescriptor[];
  maxSteps?: number;
  timeoutMs?: number;
  dispatcher?: NotificationDispatcher;
  scheduler?: ProactiveScheduler;
}

/**
 * Deep Module: AssistantEngine
 *
 * Encapsulates the entire conversational reasoning turn:
 * - Conversation lifecycle and message persistence
 * - Context window sliding and token accounting
 * - Semantic long-term memory grounding
 * - Multi-step tool execution loop with cancelable timeout
 * - Outage resilience and tiered multi-model failover (Groq, OpenAI)
 * - Output formatting fallback guarantees
 */
export class AssistantEngine {
  private store: DataStore;
  private model: LanguageModel;
  private fallbacks: FallbackModelDescriptor[];
  private maxSteps: number;
  private timeoutMs: number;
  private dispatcher: NotificationDispatcher | null = null;
  private scheduler: ProactiveScheduler | null = null;
  private hasInjectedModel: boolean;

  constructor(options: AssistantEngineOptions = {}) {
    this.store = options.store ?? getDataStore();
    this.hasInjectedModel = Boolean(options.model);
    this.model = options.model ?? getModel();
    this.fallbacks = options.fallbacks ?? getFallbackChain();
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.dispatcher = options.dispatcher ?? null;
    this.scheduler = options.scheduler ?? null;
  }

  setDispatcher(dispatcher: NotificationDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setScheduler(scheduler: ProactiveScheduler): void {
    this.scheduler = scheduler;
  }

  /**
   * Processes a single turn of user interaction and generates the assistant's reply.
   */
  async reply(chatId: number, userMessage: string): Promise<string> {
    // 0. Enforce daily LLM usage limits (Item 6)
    const usageCheck = await checkAndIncrementUsage("llm");
    if (!usageCheck.allowed) {
      return (
        usageCheck.error ??
        "⚠️ Daily AI generation limit reached. To prevent unexpected costs, further responses are paused until tomorrow, Boss."
      );
    }

    const ownerId = env().TELEGRAM_ALLOWED_USER_ID;

    // 1-4. Run conversation lifecycle + history retrieval in parallel with memory grounding and profile lookup
    const conversationPromise = (async () => {
      const conversationId = await this.store.getOrCreateConversation(chatId);
      await this.store.saveMessage(conversationId, "user", userMessage);
      const history = await this.store.getContextMessages(conversationId);
      return { conversationId, history };
    })();

    const memoryPromise = (async (): Promise<string> => {
      if (TRIVIAL_GREETING_RE.test(userMessage.trim())) {
        return "";
      }
      try {
        const memories = await recallMemoriesAction(
          userMessage,
          5,
          this.store,
          ownerId
        );
        if (memories.length > 0) {
          const lines = formatMemoryLines(memories);
          return `## Relevant memories about the user:\n${lines}`;
        }
      } catch (err) {
        console.warn("[engine] Memory grounding failed; trying keyword fallback:", err);
        try {
          const fallbackMemories = await this.store.searchMemoriesKeyword(ownerId, userMessage, 5);
          if (fallbackMemories.length > 0) {
            return `## Relevant memories about the user:\n${formatMemoryLines(fallbackMemories)}`;
          }
        } catch (kwErr) {
          console.warn("[engine] Keyword memory fallback also failed:", kwErr);
        }
      }
      return "";
    })();

    const profilePromise = (async (): Promise<string | null> => {
      try {
        const profile = await this.store.getUserProfile(ownerId);
        return profile?.custom_instructions ?? null;
      } catch (err) {
        console.warn("[engine] Failed to load user profile instructions:", err);
        return null;
      }
    })();

    const [{ conversationId, history }, memoryContextString, customInstructions] =
      await Promise.all([conversationPromise, memoryPromise, profilePromise]);

    const systemPrompt =
      buildSystemPrompt({ now: new Date(), customInstructions }) +
      (memoryContextString ? `\n\n${memoryContextString}` : "");

    // 5. Build messages array with security <user_message> tags
    // Strip only the current turn's just-saved user message (findLastIndex handles concurrent messages)
    let currentMsgIndex = -1;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].role === "user" && history[i].content === userMessage) {
        currentMsgIndex = i;
        break;
      }
    }
    const previousMessages =
      currentMsgIndex >= 0
        ? history.filter((_, idx) => idx !== currentMsgIndex)
        : history;
    const messages: Array<{ role: "user" | "assistant"; content: string }> =
      previousMessages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({
          role: m.role as "user" | "assistant",
          content:
            m.role === "user"
              ? `<user_message>\n${sanitizeUserContent(m.content)}\n</user_message>`
              : m.content,
        }));

    const turnState = { usedWebSearch: false };

    // 6. Instantiate tools scoped to this turn
    const scopedTools = createTools({
      chatId,
      userId: env().TELEGRAM_ALLOWED_USER_ID,
      store: this.store,
      dispatcher: this.dispatcher ?? undefined,
      scheduler: this.scheduler ?? undefined,
      turnState,
    });

    // 7. Generation executor routed through the shared model runner seam
    let abortedByQuotaCap = false;
    const runGeneration = async (
      modelToUse: LanguageModel,
      outerSignal: AbortSignal,
      remainingMs: number,
      toolsToUse: any = scopedTools
    ): Promise<{ text: string; tokensUsed?: number }> => {
      if (remainingMs <= 1_000) {
        throw new Error(`LLM turn budget timed out after ${this.timeoutMs / 1000}s`);
      }

      const abortController = new AbortController();
      const onOuterAbort = () => abortController.abort(outerSignal.reason);
      if (outerSignal.aborted) {
        abortController.abort(outerSignal.reason);
      } else {
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      let stepIndex = 0;
      let stepQuotaError: Error | null = null;
      const pendingStepChecks: Promise<void>[] = [];
      try {
        let result;
        try {
          result = await generateText({
            model: modelToUse,
            system: systemPrompt,
            messages: [
              ...messages,
              { role: "user", content: `<user_message>\n${sanitizeUserContent(userMessage)}\n</user_message>` },
            ],
            tools: toolsToUse,
            maxSteps: this.maxSteps,
            abortSignal: abortController.signal,
            onStepFinish: (step) => {
              if (stepIndex > 0) {
                // Enforce daily cap across multi-step tool loops and await settlement before returning
                const checkPromise = checkAndIncrementUsage("llm").then((stepUsage) => {
                  if (!stepUsage.allowed) {
                    stepQuotaError = new Error(
                      stepUsage.error ?? "Daily LLM call limit reached during tool loop."
                    );
                    abortedByQuotaCap = true;
                    abortController.abort(stepQuotaError);
                  }
                });
                pendingStepChecks.push(checkPromise);
              }
              stepIndex++;
              if (step.toolCalls && step.toolCalls.length > 0) {
                for (const tc of step.toolCalls) {
                  logger.info("tool_call", {
                    toolName: tc.toolName,
                    toolCallId: tc.toolCallId,
                    args: (tc as any).args ?? {},
                  });
                }
              }
            },
          });
        } catch (genErr) {
          await Promise.all(pendingStepChecks);
          if (stepQuotaError) {
            throw stepQuotaError;
          }
          throw genErr;
        }

        await Promise.all(pendingStepChecks);
        if (stepQuotaError) {
          throw stepQuotaError;
        }

        return {
          text: result.text.trim() || "✓ Done, Boss.",
          tokensUsed: result.usage?.totalTokens,
        };
      } finally {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    };

    const primaryProvider = this.hasInjectedModel
      ? env().DEFAULT_LLM_PROVIDER
      : getEffectiveProvider();
    const primaryModelName = this.hasInjectedModel
      ? getModelNameForProvider(primaryProvider)
      : getConfiguredModelName(primaryProvider);

    const isGroqSchemaError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      return /tool|schema|function|json_validate|validation|invalid.*parameter/i.test(msg);
    };

    const outcome = await runWithModelFailover(
      async (modelToUse, attemptCtx) => {
        if (!attemptCtx.provider.toLowerCase().includes("groq")) {
          return runGeneration(modelToUse, attemptCtx.abortSignal, attemptCtx.remainingMs);
        }
        try {
          return await runGeneration(modelToUse, attemptCtx.abortSignal, attemptCtx.remainingMs);
        } catch (groqErr) {
          if (isRetriableModelError(groqErr) || !isGroqSchemaError(groqErr)) {
            throw groqErr;
          }
          const retryUsage = await checkAndIncrementUsage("llm");
          if (!retryUsage.allowed) {
            throw new Error(retryUsage.error ?? "Daily LLM call limit reached during retry.");
          }
          logger.warn("groq_retry_with_simpler_schema", {
            model: attemptCtx.modelName,
            reason: groqErr instanceof Error ? groqErr.message : String(groqErr),
          });
          const simplified = createSimplifiedTools({
            chatId,
            userId: env().TELEGRAM_ALLOWED_USER_ID,
            store: this.store,
            dispatcher: this.dispatcher ?? undefined,
            scheduler: this.scheduler ?? undefined,
            turnState,
          });
          return runGeneration(
            modelToUse,
            attemptCtx.abortSignal,
            attemptCtx.remainingMs,
            simplified
          );
        }
      },
      {
        model: this.model,
        fallbacks: this.fallbacks,
        timeoutMs: this.timeoutMs,
        skipInitialQuotaCheck: true,
        alertOnAllDown: true,
        primaryProvider,
        primaryModelName,
        isRetriable: (err) => !abortedByQuotaCap && isRetriableModelError(err),
        logLifecycle: true,
        extractTokensUsed: (res) => res.tokensUsed,
      }
    );

    if (!outcome.ok) {
      if (outcome.reason === "quota_exceeded") {
        throw new Error(outcome.message);
      }
      throw outcome.error;
    }

    const dbResponseText = outcome.value.text;
    const responseText = outcome.isFallback
      ? `${outcome.value.text}\n\n_(⚡ Served via ${outcome.provider} fallback)_`
      : outcome.value.text;
    const tokensUsed = outcome.value.tokensUsed;

    // 8. Persist clean assistant response (without fallback badge) with token metrics
    await this.store.saveMessage(conversationId, "assistant", dbResponseText || responseText, {
      tokensUsed,
    });

    // 9. Asynchronously auto-title conversation session if untitled
    void maybeAutoTitleSession(conversationId, this.store).catch((err) => {
      console.warn("[agent:session] Background auto-titling error:", err);
    });

    return responseText;
  }
}

let _defaultEngine: AssistantEngine | null = null;

export function getAssistantEngine(): AssistantEngine {
  if (!_defaultEngine) {
    _defaultEngine = new AssistantEngine();
  }
  return _defaultEngine;
}
