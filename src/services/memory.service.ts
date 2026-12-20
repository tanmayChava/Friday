import { generateText, type LanguageModel } from "ai";
import { env } from "../config/env.js";
import type { DataStore } from "../db/datastore.js";
import { getDataStore } from "../db/datastore-provider.js";
import type { Memory } from "../db/schema.js";
import { getModel, getFallbackChain, isRetriableModelError } from "./model.service.js";
import { sendCriticalAlert } from "./alert.service.js";
import { checkAndIncrementUsage } from "./cost-tracker.service.js";
import { redactSecrets } from "../utils/sanitize.js";

export const EMBEDDING_MODEL = "gemini-embedding-2";
const SUPERSEDE_THRESHOLD = 0.85;
const EMBEDDING_TIMEOUT_MS = 12_000;
const CONTRADICTION_TIMEOUT_MS = 12_000;

/**
 * Verifies whether a new memory fact contradicts, replaces, or invalidates an existing memory fact.
 * Returns true if contradictory/superseding.
 * Returns false if complementary, distinct, or on failure (safe retention).
 */
export async function checkMemoryContradiction(
  existingFact: string,
  newFact: string,
  model?: LanguageModel
): Promise<boolean> {
  if (existingFact.trim().toLowerCase() === newFact.trim().toLowerCase()) {
    return true;
  }

  if (env().GEMINI_API_KEY === "mock_gemini_key" && !model) {
    return false;
  }

  const prompt = `Determine if the NEW statement contradicts, invalidates, or replaces the EXISTING statement.
Existing: "${existingFact}"
New: "${newFact}"

Respond with CONTRADICT if the new statement replaces, invalidates, or directly conflicts with the existing statement (e.g. "User lives in New York" vs "User moved to London").
Respond with COMPATIBLE if both statements can be simultaneously true or are complementary preferences/details (e.g. "User likes coffee" and "User likes tea").
Respond with ONLY: CONTRADICT or COMPATIBLE.`;

  const candidates: LanguageModel[] = model
    ? [model]
    : [getModel(), ...getFallbackChain().map((f) => f.model)];

  for (const activeModel of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Contradiction check timed out")), CONTRADICTION_TIMEOUT_MS);
    try {
      const usageCheck = await checkAndIncrementUsage("llm");
      if (!usageCheck.allowed) {
        return false;
      }

      const result = await generateText({
        model: activeModel,
        prompt,
        maxSteps: 1,
        abortSignal: controller.signal,
      });
      return result.text.trim().toUpperCase().includes("CONTRADICT");
    } catch (err) {
      if (!model && isRetriableModelError(err)) {
        continue;
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return false;
}

/**
 * Generates text embeddings using Google's gemini-embedding-2 model (768 dimensions).
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  const { GEMINI_API_KEY, EMBEDDING_MODEL: configuredModel } = env();
  const activeModel = configuredModel || EMBEDDING_MODEL;

  const isExplicitlyMocked = typeof (globalThis.fetch as any)?.mock !== "undefined";
  if (GEMINI_API_KEY === "mock_gemini_key" && !isExplicitlyMocked) {
    return new Array(768).fill(0.01);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error(`Embedding API timed out after ${EMBEDDING_TIMEOUT_MS / 1000}s`));
  }, EMBEDDING_TIMEOUT_MS);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${activeModel}:embedContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY,
        },
        body: JSON.stringify({
          model: `models/${activeModel}`,
          content: { parts: [{ text }] },
          outputDimensionality: 768,
        }),
        signal: controller.signal,
      }
    );

    if (!response.ok) {
      const errorDetails = await response.text().catch(() => "");
      const safeDetails = redactSecrets(errorDetails);
      throw new Error(
        `Embedding API error (${response.status} ${response.statusText}): ${safeDetails}`
      );
    }

    let data: any;
    try {
      data = await response.json();
    } catch (parseErr) {
      throw new Error(
        `Failed to parse embedding API response (${response.status}): ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
      );
    }

    if (!data?.embedding?.values || !Array.isArray(data.embedding.values)) {
      throw new Error(
        `Invalid embedding response format: expected embedding.values array, received ${JSON.stringify(data).slice(0, 200)}`
      );
    }

    return data.embedding.values;
  } catch (err) {
    if (err instanceof Error) {
      err.message = redactSecrets(err.message);
      if (err.stack) err.stack = redactSecrets(err.stack);
    } else if (typeof err === "string") {
      throw new Error(redactSecrets(err));
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── Memory Core Actions ─────────────────────────────────────────────────────

export async function rememberAction(
  content: string,
  tags: string[] = [],
  importance: number = 3,
  store: DataStore = getDataStore(),
  userId: number = env().TELEGRAM_ALLOWED_USER_ID,
  source: "user" | "web" | "system" = "user"
): Promise<Memory> {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error("Memory content cannot be empty.");
  }

  let embedding: number[] | null = null;
  try {
    embedding = await generateEmbedding(trimmed);
  } catch (err) {
    console.error("[actions:memory] CRITICAL: Failed to generate embedding for memory:", err);
    await sendCriticalAlert("embedding_failure", err, { action: "rememberAction", text: trimmed.slice(0, 100) });
    throw new Error(`Embedding generation failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Conflict detection and superseding (ADR-0004 + AUDIT-006)
  // Cap parallel contradiction checks at 1 for automated system compaction to protect daily quota
  const maxConflictChecks = source === "system" ? 1 : 3;
  const supersededIds: string[] = [];
  if (embedding) {
    try {
      const candidates = await store.matchMemories(userId, embedding, SUPERSEDE_THRESHOLD, maxConflictChecks);
      if (candidates.length > 0) {
        const checks = await Promise.all(
          candidates.map(async (candidate) => ({
            id: candidate.id,
            isContradiction: await checkMemoryContradiction(candidate.content, trimmed),
          }))
        );
        for (const check of checks) {
          if (check.isContradiction) {
            supersededIds.push(check.id);
          }
        }
      }
      if (supersededIds.length > 0) {
        console.log(`[actions:memory] Verified contradiction; superseding ${supersededIds.length} conflicting memory(ies)`);
      }
    } catch (err) {
      console.warn("[actions:memory] Conflict detection failed, proceeding with insert:", err);
    }
  }

  const memory = await store.storeMemory(userId, trimmed, tags, importance, embedding, source);

  if (supersededIds.length > 0 && memory) {
    try {
      await store.markMemoriesSuperseded(supersededIds, memory.id);
    } catch (err) {
      console.error("[actions:memory] Failed to supersede old memories after insert:", err);
    }
  }

  return memory;
}

export async function recallMemoriesAction(
  query: string,
  limit: number = 5,
  store: DataStore = getDataStore(),
  userId: number = env().TELEGRAM_ALLOWED_USER_ID
): Promise<Memory[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  // Try semantic search first; alert and rethrow on embedding failure so callers can choose fallback strategy
  let matches: Memory[] = [];
  try {
    const embedding = await generateEmbedding(trimmed);
    matches = await store.matchMemories(userId, embedding, 0.7, limit);
    if (matches.length > 0) {
      return matches;
    }
  } catch (err) {
    console.error("[actions:memory] CRITICAL: Embedding failure during recall:", err);
    await sendCriticalAlert("embedding_failure", err, { action: "recallMemoriesAction", query: trimmed.slice(0, 100) });
    throw new Error(`Embedding recall failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Fallback to keyword search when semantic search succeeded but found 0 matches
  return store.searchMemoriesKeyword(userId, trimmed, limit);
}

// ─── Ergonomic Facade Functions ──────────────────────────────────────────────

export function formatMemoryLines(
  memories: Array<Pick<Memory, "content" | "importance" | "created_at" | "source">>
): string {
  if (memories.length === 0) return "";
  return memories
    .map((m) => {
      const date = m.created_at ? m.created_at.slice(0, 10) : "";
      const dateSuffix = date ? ` (saved: ${date})` : "";
      const sourceLabel = m.source === "web" ? " [Source: Web (Untrusted)]" : "";
      return `- [importance: ${m.importance}]${sourceLabel} ${m.content}${dateSuffix}`;
    })
    .join("\n");
}

export const storeMemory = rememberAction;
export const searchMemories = recallMemoriesAction;

export async function listMemories(limit = 20): Promise<Memory[]> {
  const store = getDataStore();
  return store.listMemories(env().TELEGRAM_ALLOWED_USER_ID, limit);
}

export async function deleteMemory(memoryId: string): Promise<void> {
  const store = getDataStore();
  return store.deleteMemory(memoryId, env().TELEGRAM_ALLOWED_USER_ID);
}

export async function buildMemoryContext(
  userMessage: string
): Promise<string | null> {
  try {
    const memories = await searchMemories(userMessage, 5);
    if (memories.length === 0) return null;

    const lines = formatMemoryLines(memories);
    return `## Relevant memories about the user:\n${lines}`;
  } catch (err) {
    console.warn("[memory] buildMemoryContext failed:", err);
    return null;
  }
}
