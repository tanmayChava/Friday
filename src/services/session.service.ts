import { generateText, type LanguageModel } from "ai";
import { getDataStore } from "../db/datastore-provider.js";
import type { DataStore } from "../db/datastore.js";
import { getModel, getFallbackChain, isRetriableModelError } from "./model.service.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";
import type { ConversationSession, HistorySearchResult } from "../db/schema.js";

const AUTO_TITLE_TIMEOUT_MS = 10_000;
const _inFlightAutoTitleLocks = new Set<string>();

const TITLE_PROMPT = `You are a concise conversation titler. Given the first few messages of a dialogue between a user and their AI assistant, produce a brief 3 to 5 word topic title.
Rules:
- Be specific to the topic discussed (e.g. "Docker Deployment Setup", "Weekend Dinner Recipes", "TypeScript Type Errors").
- Do NOT use generic titles like "General Conversation" or "Chat with Assistant".
- Respond with ONLY the title. No quotes, no markdown, no punctuation.`;

/**
 * Automatically creates a 3-5 word descriptive title for an untitled conversation session
 * once it contains at least 2 messages.
 */
export async function maybeAutoTitleSession(
  conversationId: string,
  store: DataStore = getDataStore(),
  model?: LanguageModel
): Promise<string | null> {
  if (_inFlightAutoTitleLocks.has(conversationId)) {
    return null;
  }
  _inFlightAutoTitleLocks.add(conversationId);

  try {
    // 1. Guard against redundant titling: return existing title if already titled
    if (typeof store.getSession === "function") {
      const session = await store.getSession(conversationId);
      if (!session) {
        return null;
      }
      if (session.title && session.title.trim().length > 0) {
        return session.title;
      }
    }

    // 2. Requires at least 2 messages to extract a meaningful title
    const messages = await store.getSessionMessages(conversationId, 6);
    if (messages.length < 2) {
      return null;
    }

    // 3. Enforce daily LLM usage quota check
    const usageCheck = await checkAndIncrementUsage("llm");
    if (!usageCheck.allowed) {
      console.warn(`[session.service] Auto-titling skipped for ${conversationId}: LLM usage cap reached.`);
      return null;
    }

    const transcript = messages
      .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 300)}`)
      .join("\n");

    const candidates: LanguageModel[] = model
      ? [model]
      : [getModel(), ...getFallbackChain().map((f) => f.model)];

    for (const activeModel of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("Auto-title timed out")), AUTO_TITLE_TIMEOUT_MS);
      try {
        const result = await generateText({
          model: activeModel,
          system: TITLE_PROMPT,
          prompt: `Dialogue:\n${transcript}\n\nTitle:`,
          maxTokens: 20,
          abortSignal: controller.signal,
        });

        const cleanedTitle = result.text.replace(/["'`*]/g, "").trim();
        if (cleanedTitle && cleanedTitle.length > 2) {
          await store.updateSessionTitle(conversationId, cleanedTitle);
          return cleanedTitle;
        }
        return null;
      } catch (err) {
        if (!model && isRetriableModelError(err)) {
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (err) {
    console.warn(`[session.service] Auto-titling failed for ${conversationId}:`, err);
  } finally {
    _inFlightAutoTitleLocks.delete(conversationId);
  }
  return null;
}

export async function listRecentSessions(
  chatId: number,
  limit = 10,
  store: DataStore = getDataStore()
): Promise<ConversationSession[]> {
  return store.listSessions(chatId, limit);
}

export async function getActiveSession(
  chatId: number,
  store: DataStore = getDataStore()
): Promise<ConversationSession | null> {
  return store.getActiveSession(chatId);
}

export async function switchSession(
  chatId: number,
  conversationId: string,
  store: DataStore = getDataStore()
): Promise<ConversationSession> {
  return store.switchActiveSession(chatId, conversationId);
}

export async function archiveActiveSession(
  chatId: number,
  store: DataStore = getDataStore()
): Promise<void> {
  return store.archiveSession(chatId);
}

export async function getSession(
  conversationId: string,
  store: DataStore = getDataStore()
): Promise<ConversationSession | null> {
  return store.getSession(conversationId);
}

export async function deleteSession(
  conversationId: string,
  store: DataStore = getDataStore(),
  chatId?: number
): Promise<void> {
  return store.deleteSession(conversationId, chatId);
}

export async function searchChatHistory(
  chatId: number,
  query: string,
  limit = 10,
  store: DataStore = getDataStore()
): Promise<HistorySearchResult[]> {
  return store.searchMessageHistory(chatId, query, { limit });
}
