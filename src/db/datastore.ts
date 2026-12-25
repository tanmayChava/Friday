import type {
  Conversation,
  Message,
  Memory,
  Reminder,
  UserProfile,
  MessageRole,
  Json,
  ConversationSession,
  HistorySearchResult,
} from "./schema.js";

export const ACTIVE_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CONTEXT_BRIDGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const BRIEFING_CLAIM_LEASE_MS = 120_000;

/**
 * Shared keyword query tokenizer used by both Supabase and in-memory adapters
 * so keyword matching stays consistent across production and tests.
 */
export function tokenizeKeywordQuery(query: string, minLength = 2, maxTokens = 6): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  return trimmed
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[,()"\\]/g, "").trim())
    .filter((w) => w.length >= minLength)
    .slice(0, maxTokens);
}

export interface DataStore {
  // ─── Conversations & Messages ──────────────────────────
  getOrCreateConversation(chatId: number): Promise<string>;
  saveMessage(
    conversationId: string,
    role: MessageRole,
    content: string,
    options?: {
      toolName?: string;
      toolCallId?: string;
      tokensUsed?: number;
    }
  ): Promise<void>;
  getContextMessages(
    conversationId: string,
    limit?: number
  ): Promise<Array<{ role: MessageRole; content: string }>>;
  clearConversation(chatId: number, userId?: number): Promise<void>;
  getOldMessages(
    cutoffDateIso: string,
    limit?: number
  ): Promise<Array<{ conversation_id: string }>>;
  getConversationMessagesBefore(
    conversationId: string,
    cutoffDateIso: string,
    limit?: number
  ): Promise<Array<{ id: string; role: MessageRole; content: string; created_at: string }>>;
  deleteConversationMessagesBefore(
    conversationId: string,
    cutoffDateIso: string
  ): Promise<number>;
  deleteMessagesByIds(messageIds: string[]): Promise<number>;
  markMessagesCompacted(messageIds: string[]): Promise<number>;

  // ─── Sessions & History Search ─────────────────────────
  listSessions(chatId: number, limit?: number): Promise<ConversationSession[]>;
  getActiveSession(chatId: number): Promise<ConversationSession | null>;
  getSession(conversationId: string): Promise<ConversationSession | null>;
  switchActiveSession(chatId: number, targetConversationId: string): Promise<ConversationSession>;
  updateSessionTitle(conversationId: string, title: string): Promise<void>;
  archiveSession(chatId: number): Promise<void>;
  deleteSession(conversationId: string, chatId?: number): Promise<void>;
  getSessionMessages(
    conversationId: string,
    limit?: number
  ): Promise<Array<{ id: string; role: MessageRole; content: string; created_at: string }>>;
  searchMessageHistory(
    chatId: number,
    query: string,
    options?: { limit?: number; conversationId?: string }
  ): Promise<HistorySearchResult[]>;

  // ─── Long-Term Memories ────────────────────────────────
  storeMemory(
    userId: number,
    content: string,
    tags: string[],
    importance: number,
    embedding: number[] | null,
    source?: "user" | "web" | "system"
  ): Promise<Memory>;
  updateMemoryEmbedding(id: string, embedding: number[] | null): Promise<void>;
  matchMemories(
    userId: number,
    queryEmbedding: number[],
    threshold: number,
    limit: number
  ): Promise<Array<Memory & { similarity: number }>>;
  searchMemoriesKeyword(
    userId: number,
    query: string,
    limit: number
  ): Promise<Memory[]>;
  markMemoriesSuperseded(
    supersededIds: string[],
    newMemoryId: string
  ): Promise<void>;
  listMemories(userId: number, limit?: number): Promise<Memory[]>;
  deleteMemory(memoryId: string, userId?: number): Promise<void>;
  getMemoryCount(userId?: number): Promise<number>;

  // ─── Reminders ─────────────────────────────────────────
  createReminder(params: {
    userId: number;
    chatId: number;
    message: string;
    triggerAt: string;
    isRecurring?: boolean;
    cronExpression?: string | null;
  }): Promise<Reminder>;
  listActiveReminders(userId: number, limit?: number): Promise<Reminder[]>;
  getDueReminders(nowIso: string): Promise<Reminder[]>;
  claimDueReminders(nowIso: string, leaseDurationMs: number): Promise<Reminder[]>;
  getReminder(id: string, userId: number): Promise<Reminder | null>;
  updateReminder(id: string, updates: Partial<Reminder>, userId?: number): Promise<Reminder>;
  getTodayReminders(userId: number, endOfDayIso: string, startOfDayIso?: string): Promise<Reminder[]>;
  getActiveReminderCount(userId?: number): Promise<number>;

  // ─── Scheduled Briefings & Concurrency ─────────────────
  claimDailyBriefing(userId: number, briefingDate: string, scheduledAtIso: string): Promise<boolean>;
  releaseDailyBriefingClaim?(userId: number, briefingDate: string): Promise<void>;
  markDailyBriefingSent(userId: number, briefingDate: string, modelUsed?: string): Promise<void>;
  getLastBriefingDate(userId: number): Promise<string | null>;

  // ─── User Profile & Telemetry ──────────────────────────
  getUserProfile(userId: number): Promise<UserProfile | null>;
  upsertUserProfile(
    profile: Partial<UserProfile> & { id: number }
  ): Promise<void>;
  logActivity(
    userId: number | null,
    eventType: string,
    payload?: Json,
    error?: string | null
  ): Promise<void>;
  getActivityLogs?(
    eventType: string,
    dateStr?: string
  ): Promise<Array<{ created_at: string; payload: Json | null }>>;
}
