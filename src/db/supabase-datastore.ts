import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Database,
  MessageRole,
  Memory,
  Reminder,
  UserProfile,
  Json,
  ConversationSession,
  HistorySearchResult,
} from "./schema.js";
import type { DataStore } from "./datastore.js";
import { getSupabaseClient } from "./supabase.js";
import { escapeSqlWildcards } from "../utils/sanitize.js";

export class SupabaseDataStore implements DataStore {
  private db: SupabaseClient<Database>;

  constructor(client?: SupabaseClient<Database>) {
    this.db = client ?? getSupabaseClient();
  }

  // ─── Conversations & Messages ──────────────────────────

  async getOrCreateConversation(chatId: number): Promise<string> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    // Look for recent active conversation (last 24h)
    const { data: existing, error: findError } = await this.db
      .from("conversations")
      .select("id")
      .eq("telegram_chat_id", chatId)
      .eq("is_active", true)
      .gte("updated_at", cutoff)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (findError) {
      throw new Error(`Failed to look up active conversation: ${findError.message}`);
    }

    if (existing) return existing.id;

    // Archive only stale active conversations (>24h) so concurrent fresh creations are never deactivated
    const { error: deactivateError } = await this.db
      .from("conversations")
      .update({ is_active: false })
      .eq("telegram_chat_id", chatId)
      .eq("is_active", true)
      .lt("updated_at", cutoff);

    if (deactivateError) {
      console.warn("[supabase-store] Error deactivating older sessions:", deactivateError.message);
    }

    const { data, error } = await this.db
      .from("conversations")
      .insert({
        telegram_chat_id: chatId,
        is_active: true,
      })
      .select("id")
      .single();

    if (error || !data) {
      // Concurrency recovery: If unique constraint was hit due to concurrent insertion
      // (violating oneactiveconv / one_active_conv), fetch and return the active conversation
      const { data: retryActive } = await this.db
        .from("conversations")
        .select("id")
        .eq("telegram_chat_id", chatId)
        .eq("is_active", true)
        .gte("updated_at", cutoff)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (retryActive) {
        return retryActive.id;
      }

      throw new Error(`Failed to create conversation: ${error?.message ?? "unknown error"}`);
    }

    return data.id;
  }

  async saveMessage(
    conversationId: string,
    role: MessageRole,
    content: string,
    options: {
      toolName?: string;
      toolCallId?: string;
      tokensUsed?: number;
    } = {}
  ): Promise<void> {
    const { error } = await this.db.from("messages").insert({
      conversation_id: conversationId,
      role,
      content,
      tool_name: options.toolName ?? null,
      tool_call_id: options.toolCallId ?? null,
      tokens_used: options.tokensUsed ?? null,
    });

    if (error) {
      console.error("[supabase-store] Failed to save message:", error.message);
      throw new Error(`Failed to save message: ${error.message}`);
    }

    const { error: touchError } = await this.db
      .from("conversations")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", conversationId);

    if (touchError) {
      console.warn("[supabase-store] Failed to update conversation timestamp:", touchError.message);
    }
  }

  async getContextMessages(
    conversationId: string,
    limit = 20
  ): Promise<Array<{ role: MessageRole; content: string }>> {
    if (limit <= 0) return [];

    // Resolve conversation metadata and last clear timestamp up front so cleared history
    // is excluded from both the active conversation and any bridged prior session.
    let conv: { telegram_chat_id: number; created_at: string } | null = null;
    let lastClearCreatedAt: string | null = null;
    try {
      const { data: convRow, error: convErr } = await this.db
        .from("conversations")
        .select("telegram_chat_id, created_at")
        .eq("id", conversationId)
        .maybeSingle();
      if (convErr) {
        console.warn("[supabase-store] Failed to fetch conversation metadata:", convErr.message);
      }
      conv = convRow ?? null;

      if (conv) {
        const { data: lastClear, error: clearErr } = await this.db
          .from("activity_logs")
          .select("created_at")
          .eq("event_type", "conversation_cleared")
          .contains("payload", { chat_id: conv.telegram_chat_id })
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (clearErr) {
          console.warn("[supabase-store] Failed to fetch conversation_cleared log:", clearErr.message);
        }
        lastClearCreatedAt = lastClear?.created_at ?? null;
      }
    } catch (err) {
      console.warn("[supabase-store] Failed to fetch conversation clear state:", err);
    }

    let currentQuery = this.db
      .from("messages")
      .select("role, content")
      .eq("conversation_id", conversationId)
      .is("compacted_at", null);

    if (lastClearCreatedAt) {
      currentQuery = currentQuery.gt("created_at", lastClearCreatedAt);
    }

    const { data, error } = await currentQuery
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) {
      console.error("[supabase-store] Failed to fetch context messages:", error.message);
      throw new Error(`Failed to fetch context messages: ${error.message}`);
    }

    const currentMessages = (data ?? []).reverse();
    if (currentMessages.length >= limit || !conv) {
      return currentMessages;
    }

    // Bridge prior conversation if active session has fewer than limit messages
    try {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: priorConv } = await this.db
        .from("conversations")
        .select("id")
        .eq("telegram_chat_id", conv.telegram_chat_id)
        .neq("id", conversationId)
        .gte("updated_at", sevenDaysAgo)
        .lte("updated_at", conv.created_at)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (priorConv) {
        const needed = limit - currentMessages.length;
        let priorQuery = this.db
          .from("messages")
          .select("role, content")
          .eq("conversation_id", priorConv.id)
          .is("compacted_at", null);

        if (lastClearCreatedAt) {
          priorQuery = priorQuery.gt("created_at", lastClearCreatedAt);
        }

        const { data: priorData } = await priorQuery
          .order("created_at", { ascending: false })
          .limit(needed);

        if (priorData && priorData.length > 0) {
          return [...priorData.reverse(), ...currentMessages];
        }
      }
    } catch (err) {
      console.warn("[supabase-store] Failed to bridge previous conversation context:", err);
    }

    return currentMessages;
  }

  async clearConversation(chatId: number, userId?: number): Promise<void> {
    const { error } = await this.db
      .from("conversations")
      .update({ is_active: false })
      .eq("telegram_chat_id", chatId)
      .eq("is_active", true);

    if (error) {
      console.warn("[supabase-store] Error archiving active conversation on clear:", error.message);
    }

    await this.logActivity(userId ?? null, "conversation_cleared", { chat_id: chatId });
  }

  // ─── Sessions & History Search ─────────────────────────

  async listSessions(chatId: number, limit = 10): Promise<ConversationSession[]> {
    const { data: convs, error } = await this.db
      .from("conversations")
      .select("id, telegram_chat_id, title, summary, is_active, created_at, updated_at")
      .eq("telegram_chat_id", chatId)
      .order("updated_at", { ascending: false })
      .limit(limit);

    if (error || !convs) {
      console.error("[supabase-store] Failed to list sessions:", error?.message);
      return [];
    }

    // Fetch message counts using lightweight HEAD count queries (avoids downloading message rows)
    const convIds = convs.map((c) => c.id);
    const countMap = new Map<string, number>();

    if (convIds.length > 0) {
      await Promise.all(
        convs.map(async (c) => {
          const { count, error: countErr } = await this.db
            .from("messages")
            .select("id", { count: "exact", head: true })
            .eq("conversation_id", c.id);
          if (!countErr && count !== null) {
            countMap.set(c.id, count);
          }
        })
      );
    }

    return convs.map((c) => ({
      id: c.id,
      telegramChatId: c.telegram_chat_id,
      title: c.title,
      summary: c.summary,
      isActive: c.is_active,
      messageCount: countMap.get(c.id) ?? 0,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));
  }

  async getSession(conversationId: string): Promise<ConversationSession | null> {
    const { data, error } = await this.db
      .from("conversations")
      .select("id, telegram_chat_id, title, summary, is_active, created_at, updated_at")
      .eq("id", conversationId)
      .maybeSingle();

    if (error || !data) {
      return null;
    }

    const { count } = await this.db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", data.id);

    return {
      id: data.id,
      telegramChatId: data.telegram_chat_id,
      title: data.title,
      summary: data.summary,
      isActive: data.is_active,
      messageCount: count ?? 0,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  async getActiveSession(chatId: number): Promise<ConversationSession | null> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await this.db
      .from("conversations")
      .select("id, telegram_chat_id, title, summary, is_active, created_at, updated_at")
      .eq("telegram_chat_id", chatId)
      .eq("is_active", true)
      .gte("updated_at", cutoff)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) {
      return null;
    }

    const { count } = await this.db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", data.id);

    return {
      id: data.id,
      telegramChatId: data.telegram_chat_id,
      title: data.title,
      summary: data.summary,
      isActive: data.is_active,
      messageCount: count ?? 0,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  async switchActiveSession(
    chatId: number,
    targetConversationId: string
  ): Promise<ConversationSession> {
    // 1. Validate target session exists and belongs to this chat before touching active state
    const { data: target, error: findErr } = await this.db
      .from("conversations")
      .select("id")
      .eq("id", targetConversationId)
      .eq("telegram_chat_id", chatId)
      .maybeSingle();

    if (findErr || !target) {
      throw new Error(
        `Failed to switch to session ${targetConversationId}: ${findErr?.message ?? "Not found"}`
      );
    }

    const activateTarget = async () => {
      const { error: deactivateErr } = await this.db
        .from("conversations")
        .update({ is_active: false })
        .eq("telegram_chat_id", chatId)
        .eq("is_active", true)
        .neq("id", targetConversationId);

      if (deactivateErr) {
        throw new Error(`Failed to deactivate other sessions: ${deactivateErr.message}`);
      }

      const nowIso = new Date().toISOString();
      return this.db
        .from("conversations")
        .update({ is_active: true, updated_at: nowIso })
        .eq("id", targetConversationId)
        .eq("telegram_chat_id", chatId)
        .select("id, telegram_chat_id, title, summary, is_active, created_at, updated_at")
        .single();
    };

    // 2. Deactivate others and activate target; retry once if a concurrent insert hit oneactiveconv
    let { data, error } = await activateTarget();
    if (error && (error.code === "23505" || error.message.includes("oneactiveconv") || error.message.includes("one_active_conv"))) {
      ({ data, error } = await activateTarget());
    }

    if (error || !data) {
      throw new Error(`Failed to switch to session ${targetConversationId}: ${error?.message ?? "Not found"}`);
    }

    const { count } = await this.db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", data.id);

    return {
      id: data.id,
      telegramChatId: data.telegram_chat_id,
      title: data.title,
      summary: data.summary,
      isActive: data.is_active,
      messageCount: count ?? 0,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  async updateSessionTitle(conversationId: string, title: string): Promise<void> {
    const { data, error } = await this.db
      .from("conversations")
      .update({ title: title.trim(), updated_at: new Date().toISOString() })
      .eq("id", conversationId)
      .select("id")
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update session title: ${error.message}`);
    }
    if (!data) {
      throw new Error(`Session ${conversationId} not found`);
    }
  }

  async archiveSession(chatId: number): Promise<void> {
    const { error } = await this.db
      .from("conversations")
      .update({ is_active: false })
      .eq("telegram_chat_id", chatId)
      .eq("is_active", true);

    if (error) {
      console.warn("[supabase-store] Failed to archive session:", error.message);
    }
  }

  async deleteSession(conversationId: string, chatId?: number): Promise<void> {
    let query = this.db.from("conversations").delete().eq("id", conversationId);
    if (chatId !== undefined) {
      query = query.eq("telegram_chat_id", chatId);
    }
    const { error } = await query;

    if (error) {
      throw new Error(`Failed to delete session: ${error.message}`);
    }
  }

  async getSessionMessages(
    conversationId: string,
    limit = 50
  ): Promise<Array<{ id: string; role: MessageRole; content: string; created_at: string }>> {
    if (limit <= 0) return [];
    const { data, error } = await this.db
      .from("messages")
      .select("id, role, content, created_at")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error || !data) {
      return [];
    }
    return [...data].reverse();
  }

  async searchMessageHistory(
    chatId: number,
    query: string,
    options?: { limit?: number; conversationId?: string }
  ): Promise<HistorySearchResult[]> {
    const limit = options?.limit ?? 10;
    const trimmed = query.trim();
    if (limit <= 0 || !trimmed) return [];

    let convQuery = this.db
      .from("conversations")
      .select("id, title")
      .eq("telegram_chat_id", chatId);

    if (options?.conversationId) {
      convQuery = convQuery.eq("id", options.conversationId);
    }

    const { data: convs, error: convErr } = await convQuery;
    if (convErr || !convs || convs.length === 0) {
      return [];
    }

    const titleMap = new Map<string, string | null>();
    const convIds: string[] = [];
    for (const c of convs) {
      titleMap.set(c.id, c.title);
      convIds.push(c.id);
    }

    const qLower = trimmed.toLowerCase();
    const qWords = qLower.split(/\s+/).filter((w) => w.length > 0);
    const CONV_BATCH_SIZE = 100;
    const rawMatches: Array<{
      id: string;
      conversation_id: string;
      role: MessageRole;
      content: string;
      created_at: string;
    }> = [];

    for (let i = 0; i < convIds.length; i += CONV_BATCH_SIZE) {
      const batchIds = convIds.slice(i, i + CONV_BATCH_SIZE);
      let msgQuery = this.db
        .from("messages")
        .select("id, conversation_id, role, content, created_at")
        .in("conversation_id", batchIds);

      if (qWords.length <= 1) {
        const escapedWord = escapeSqlWildcards(qWords[0] ?? trimmed);
        msgQuery = msgQuery.ilike("content", `%${escapedWord}%`);
      } else {
        // Strip PostgREST filter syntax characters so user input cannot break or inject `.or()`
        const safeWords = qWords
          .map((w) => w.replace(/[,()"\\]/g, "").trim())
          .filter((w) => w.length > 0);
        if (safeWords.length === 0) {
          continue;
        }
        const orFilter = safeWords
          .map((w) => `content.ilike.*${escapeSqlWildcards(w)}*`)
          .join(",");
        msgQuery = msgQuery.or(orFilter);
      }

      const batchLimit = Math.max(limit * 5, 50);
      const { data: messages, error: msgErr } = await msgQuery
        .order("created_at", { ascending: false })
        .limit(batchLimit);

      if (msgErr) {
        console.warn("[supabase-store] History search failed:", msgErr.message);
        continue;
      }
      if (messages) {
        rawMatches.push(...messages);
      }
    }

    const deduped = new Map<string, HistorySearchResult>();
    for (const m of rawMatches) {
      if (deduped.has(m.id)) continue;
      const contentLower = m.content.toLowerCase();
      const matchesFull = contentLower.includes(qLower);
      const matchedWords = qWords.filter((w) => contentLower.includes(w)).length;
      const score = matchesFull ? 1.0 : matchedWords / Math.max(qWords.length, 1);
      deduped.set(m.id, {
        messageId: m.id,
        conversationId: m.conversation_id,
        sessionTitle: titleMap.get(m.conversation_id) ?? null,
        role: m.role,
        content: m.content,
        createdAt: m.created_at,
        similarity: score,
      });
    }

    return Array.from(deduped.values())
      .sort((a, b) => {
        const scoreDiff = (b.similarity ?? 0) - (a.similarity ?? 0);
        if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      })
      .slice(0, limit);
  }

  async getOldMessages(
    cutoffDateIso: string,
    limit = 100
  ): Promise<Array<{ conversation_id: string }>> {
    if (limit <= 0) return [];

    const PAGE_SIZE = 1000;
    const MAX_PAGES = 20;
    const seen = new Set<string>();
    const unique: Array<{ conversation_id: string }> = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data, error } = await this.db
        .from("messages")
        .select("conversation_id")
        .is("compacted_at", null)
        .lt("created_at", cutoffDateIso)
        .order("created_at", { ascending: true })
        .range(from, to);

      if (error) {
        console.error("[supabase-store] Failed to get old messages:", error.message);
        return unique;
      }

      const rows = data ?? [];
      for (const row of rows) {
        if (!seen.has(row.conversation_id)) {
          seen.add(row.conversation_id);
          unique.push(row);
          if (unique.length >= limit) return unique;
        }
      }

      if (rows.length < PAGE_SIZE) break;
    }

    return unique;
  }

  async getConversationMessagesBefore(
    conversationId: string,
    cutoffDateIso: string,
    limit = 50
  ): Promise<Array<{ id: string; role: MessageRole; content: string; created_at: string }>> {
    const { data, error } = await this.db
      .from("messages")
      .select("id, role, content, created_at")
      .eq("conversation_id", conversationId)
      .is("compacted_at", null)
      .lt("created_at", cutoffDateIso)
      .order("created_at", { ascending: true })
      .limit(limit);

    if (error || !data) {
      return [];
    }
    return data;
  }

  async deleteConversationMessagesBefore(
    conversationId: string,
    cutoffDateIso: string
  ): Promise<number> {
    const { count, error } = await this.db
      .from("messages")
      .delete({ count: "exact" })
      .eq("conversation_id", conversationId)
      .lt("created_at", cutoffDateIso);

    if (error) {
      console.error("[supabase-store] Failed to delete messages:", error.message);
      throw new Error(`Failed to delete messages: ${error.message}`);
    }
    return count ?? 0;
  }

  async deleteMessagesByIds(messageIds: string[]): Promise<number> {
    if (messageIds.length === 0) return 0;
    const { count, error } = await this.db
      .from("messages")
      .delete({ count: "exact" })
      .in("id", messageIds);

    if (error) {
      console.error("[supabase-store] Failed to delete messages by IDs:", error.message);
      throw new Error(`Failed to delete messages by IDs: ${error.message}`);
    }
    return count ?? 0;
  }

  async markMessagesCompacted(messageIds: string[]): Promise<number> {
    if (messageIds.length === 0) return 0;
    const { count, error } = await this.db
      .from("messages")
      .update({ compacted_at: new Date().toISOString() }, { count: "exact" })
      .in("id", messageIds);

    if (error) {
      console.error("[supabase-store] Failed to mark messages compacted:", error.message);
      throw new Error(`Failed to mark messages compacted: ${error.message}`);
    }
    return count ?? 0;
  }

  // ─── Long-Term Memories ────────────────────────────────

  async storeMemory(
    userId: number,
    content: string,
    tags: string[],
    importance: number,
    embedding: number[] | null,
    source: "user" | "web" | "system" = "user"
  ): Promise<Memory> {
    const { data, error } = await this.db
      .from("memories")
      .insert({
        user_id: userId,
        content,
        tags,
        embedding,
        importance,
        source,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(`Failed to store memory: ${error?.message ?? "unknown error"}`);
    }
    return data;
  }

  async updateMemoryEmbedding(id: string, embedding: number[] | null): Promise<void> {
    const { error } = await this.db
      .from("memories")
      .update({ embedding, updated_at: new Date().toISOString() })
      .eq("id", id);

    if (error) {
      throw new Error(`Failed to update memory embedding: ${error.message}`);
    }
  }

  async matchMemories(
    userId: number,
    queryEmbedding: number[],
    threshold: number,
    limit: number
  ): Promise<Array<Memory & { similarity: number }>> {
    const { data, error } = await this.db.rpc("match_memories", {
      query_embedding: queryEmbedding,
      match_threshold: threshold,
      match_count: limit,
      p_user_id: userId,
    });

    if (error) {
      console.error("[supabase-store] match_memories RPC error:", error.message);
      throw new Error(`match_memories RPC failed: ${error.message}`);
    }
    return (data ?? []) as Array<Memory & { similarity: number }>;
  }

  async searchMemoriesKeyword(
    userId: number,
    query: string,
    limit: number
  ): Promise<Memory[]> {
    const trimmed = query.trim();
    if (!trimmed || limit <= 0) return [];
    const tokens = trimmed
      .toLowerCase()
      .split(/\s+/)
      .map((w) => w.replace(/[,()"\\]/g, "").trim())
      .filter((w) => w.length >= 2)
      .slice(0, 6);

    let dbQuery = this.db
      .from("memories")
      .select()
      .eq("user_id", userId)
      .eq("is_active", true);

    if (tokens.length <= 1) {
      const escapedQuery = escapeSqlWildcards(tokens[0] ?? trimmed);
      dbQuery = dbQuery.ilike("content", `%${escapedQuery}%`);
    } else {
      const orFilter = tokens
        .map((t) => `content.ilike.*${escapeSqlWildcards(t)}*`)
        .join(",");
      dbQuery = dbQuery.or(orFilter);
    }

    const { data, error } = await dbQuery
      .order("importance", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) {
      throw new Error(`Failed to search memories: ${error.message}`);
    }
    return data ?? [];
  }

  async markMemoriesSuperseded(
    supersededIds: string[],
    newMemoryId: string
  ): Promise<void> {
    if (supersededIds.length === 0) return;
    const { error } = await this.db
      .from("memories")
      .update({ is_active: false, superseded_by: newMemoryId })
      .in("id", supersededIds);

    if (error) {
      console.error("[supabase-store] Failed to mark memories superseded:", error.message);
      throw new Error(`Failed to mark memories superseded: ${error.message}`);
    }
  }

  async listMemories(userId: number, limit = 20): Promise<Memory[]> {
    if (limit <= 0) return [];

    const PAGE_SIZE = 1000;
    if (limit <= PAGE_SIZE) {
      const { data, error } = await this.db
        .from("memories")
        .select()
        .eq("user_id", userId)
        .eq("is_active", true)
        .order("importance", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(limit);

      if (error) {
        throw new Error(`Failed to list memories: ${error.message}`);
      }
      return data ?? [];
    }

    const all: Memory[] = [];
    let offset = 0;
    while (all.length < limit) {
      const batchLimit = Math.min(PAGE_SIZE, limit - all.length);
      const { data, error } = await this.db
        .from("memories")
        .select()
        .eq("user_id", userId)
        .eq("is_active", true)
        .order("importance", { ascending: false })
        .order("created_at", { ascending: false })
        .range(offset, offset + batchLimit - 1);

      if (error) {
        throw new Error(`Failed to list memories: ${error.message}`);
      }
      const rows = data ?? [];
      all.push(...rows);
      if (rows.length < batchLimit) break;
      offset += rows.length;
    }

    return all;
  }

  async deleteMemory(memoryId: string, userId?: number): Promise<void> {
    let query = this.db.from("memories").delete().eq("id", memoryId);
    if (userId !== undefined) {
      query = query.eq("user_id", userId);
    }
    const { error } = await query;
    if (error) {
      throw new Error(`Failed to delete memory: ${error.message}`);
    }
  }

  async getMemoryCount(userId?: number): Promise<number> {
    let query = this.db.from("memories").select("*", { count: "exact", head: true });
    if (userId) {
      query = query.eq("user_id", userId).eq("is_active", true);
    }
    const { count, error } = await query;
    if (error) {
      throw new Error(`Failed to get memory count: ${error.message}`);
    }
    return count ?? 0;
  }

  // ─── Reminders ─────────────────────────────────────────

  async createReminder(params: {
    userId: number;
    chatId: number;
    message: string;
    triggerAt: string;
    isRecurring?: boolean;
    cronExpression?: string | null;
  }): Promise<Reminder> {
    const { data, error } = await this.db
      .from("reminders")
      .insert({
        user_id: params.userId,
        telegram_chat_id: params.chatId,
        message: params.message,
        trigger_at: params.triggerAt,
        is_recurring: params.isRecurring ?? false,
        cron_expression: params.cronExpression ?? null,
        is_completed: false,
        is_cancelled: false,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(`Failed to create reminder: ${error?.message ?? "unknown error"}`);
    }
    return data;
  }

  async listActiveReminders(userId: number, limit = 20): Promise<Reminder[]> {
    const { data, error } = await this.db
      .from("reminders")
      .select()
      .eq("user_id", userId)
      .eq("is_cancelled", false)
      .eq("is_completed", false)
      .order("trigger_at", { ascending: true })
      .limit(limit);

    if (error) {
      throw new Error(`Failed to list reminders: ${error.message}`);
    }
    return data ?? [];
  }

  async getDueReminders(nowIso: string): Promise<Reminder[]> {
    const { data, error } = await this.db
      .from("reminders")
      .select()
      .lte("trigger_at", nowIso)
      .eq("is_completed", false)
      .eq("is_cancelled", false);

    if (error) {
      console.error("[supabase-store] Error fetching due reminders:", error.message);
      return [];
    }
    return data ?? [];
  }

  async claimDueReminders(nowIso: string, leaseDurationMs: number): Promise<Reminder[]> {
    const nowTime = new Date(nowIso).getTime();
    const leaseUntilIso = new Date(nowTime + leaseDurationMs).toISOString();

    const { data: candidates, error: findError } = await this.db
      .from("reminders")
      .select()
      .lte("trigger_at", nowIso)
      .eq("is_completed", false)
      .eq("is_cancelled", false)
      .is("sent_at", null)
      .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
      .order("trigger_at", { ascending: true })
      .limit(50);

    if (findError) {
      console.error("[supabase-store] Error fetching due reminders to claim:", findError.message);
      return [];
    }

    if (!candidates || candidates.length === 0) {
      return [];
    }

    const results = await Promise.all(
      candidates.map(async (reminder) => {
        let updateQuery = this.db
          .from("reminders")
          .update({
            lease_until: leaseUntilIso,
            delivery_attempts: (reminder.delivery_attempts ?? 0) + 1,
          })
          .eq("id", reminder.id)
          .eq("is_completed", false)
          .eq("is_cancelled", false)
          .is("sent_at", null);

        if (reminder.lease_until === null) {
          updateQuery = updateQuery.is("lease_until", null);
        } else {
          updateQuery = updateQuery.eq("lease_until", reminder.lease_until);
        }

        const { data: updated, error: updateError } = await updateQuery.select().maybeSingle();
        return !updateError && updated ? (updated as Reminder) : null;
      })
    );

    return results.filter((r): r is Reminder => r !== null);
  }

  async getReminder(id: string, userId: number): Promise<Reminder | null> {
    const { data, error } = await this.db
      .from("reminders")
      .select()
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      console.warn("[supabase-store] Error fetching reminder:", error.message);
      return null;
    }
    return data;
  }

  async updateReminder(id: string, updates: Partial<Reminder>, userId?: number): Promise<Reminder> {
    const finalUpdates = { ...updates };
    if (updates.is_completed && !finalUpdates.sent_at) {
      finalUpdates.sent_at = new Date().toISOString();
    }
    let query = this.db.from("reminders").update(finalUpdates).eq("id", id);
    if (userId !== undefined) {
      query = query.eq("user_id", userId);
    }
    const { data, error } = await query.select().single();

    if (error || !data) {
      throw new Error(`Failed to update reminder: ${error?.message ?? "unknown error"}`);
    }
    return data;
  }

  async getTodayReminders(userId: number, endOfDayIso: string, startOfDayIso?: string): Promise<Reminder[]> {
    let query = this.db
      .from("reminders")
      .select()
      .eq("user_id", userId)
      .eq("is_completed", false)
      .eq("is_cancelled", false)
      .lte("trigger_at", endOfDayIso);

    if (startOfDayIso) {
      query = query.gte("trigger_at", startOfDayIso);
    }

    const { data, error } = await query.order("trigger_at", { ascending: true });

    if (error) {
      console.warn("[supabase-store] Error fetching today reminders:", error.message);
      return [];
    }
    return data ?? [];
  }

  async getActiveReminderCount(userId?: number): Promise<number> {
    let query = this.db
      .from("reminders")
      .select("*", { count: "exact", head: true })
      .eq("is_completed", false)
      .eq("is_cancelled", false);

    if (userId) {
      query = query.eq("user_id", userId);
    }
    const { count, error } = await query;
    if (error) {
      throw new Error(`Failed to get active reminder count: ${error.message}`);
    }
    return count ?? 0;
  }

  // ─── Scheduled Briefings & Concurrency ─────────────────

  async claimDailyBriefing(userId: number, briefingDate: string, scheduledAtIso: string): Promise<boolean> {
    const nowIso = new Date().toISOString();
    // 1. Try to insert new claim
    const { data: inserted, error: insertError } = await this.db
      .from("scheduled_briefings")
      .insert({
        user_id: userId,
        briefing_date: briefingDate,
        scheduled_at: scheduledAtIso,
        claimed_at: nowIso,
      })
      .select()
      .maybeSingle();

    if (!insertError && inserted) {
      return true;
    }

    // Only attempt stale-claim takeover on unique conflict; propagate real DB errors
    if (insertError && insertError.code && insertError.code !== "23505") {
      throw new Error(`Failed to claim daily briefing: ${insertError.message}`);
    }

    // 2. If already exists, attempt atomic claim update where sent_at IS NULL and claimed_at expired
    const twoMinutesAgoIso = new Date(Date.now() - 120_000).toISOString();
    const { data: updated, error: updateError } = await this.db
      .from("scheduled_briefings")
      .update({ claimed_at: nowIso })
      .eq("user_id", userId)
      .eq("briefing_date", briefingDate)
      .is("sent_at", null)
      .or(`claimed_at.is.null,claimed_at.lt.${twoMinutesAgoIso}`)
      .select()
      .maybeSingle();

    if (updateError) {
      throw new Error(`Failed to update daily briefing claim: ${updateError.message}`);
    }
    return Boolean(updated);
  }

  async releaseDailyBriefingClaim(userId: number, briefingDate: string): Promise<void> {
    const { error } = await this.db
      .from("scheduled_briefings")
      .update({ claimed_at: null })
      .eq("user_id", userId)
      .eq("briefing_date", briefingDate)
      .is("sent_at", null);

    if (error) {
      console.warn("[supabase-store] Failed to release daily briefing claim:", error.message);
    }
  }

  async markDailyBriefingSent(userId: number, briefingDate: string, modelUsed?: string): Promise<void> {
    const nowIso = new Date().toISOString();
    const { error } = await this.db
      .from("scheduled_briefings")
      .update({
        sent_at: nowIso,
        ...(modelUsed ? { model_used: modelUsed } : {}),
      })
      .eq("user_id", userId)
      .eq("briefing_date", briefingDate);

    if (error) {
      throw new Error(`Failed to mark daily briefing sent: ${error.message}`);
    }
  }

  async getLastBriefingDate(userId: number): Promise<string | null> {
    const { data, error } = await this.db
      .from("scheduled_briefings")
      .select("briefing_date")
      .eq("user_id", userId)
      .not("sent_at", "is", null)
      .order("briefing_date", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    return (data as { briefing_date: string }).briefing_date;
  }

  // ─── User Profile & Telemetry ──────────────────────────

  async getUserProfile(userId: number): Promise<UserProfile | null> {
    const { data, error } = await this.db
      .from("user_profiles")
      .select()
      .eq("id", userId)
      .maybeSingle();

    if (error) {
      console.warn("[supabase-store] Error fetching user profile:", error.message);
      return null;
    }
    return data;
  }

  async upsertUserProfile(
    profile: Partial<UserProfile> & { id: number }
  ): Promise<void> {
    const { error } = await this.db
      .from("user_profiles")
      .upsert(
        {
          ...profile,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" }
      );

    if (error) {
      console.error("[supabase-store] Failed to upsert user profile:", error.message);
      throw new Error(`Failed to upsert user profile: ${error.message}`);
    }
  }

  async logActivity(
    userId: number | null,
    eventType: string,
    payload?: Json,
    error?: string | null
  ): Promise<void> {
    try {
      const { error: insertError } = await this.db.from("activity_logs").insert({
        user_id: userId,
        event_type: eventType,
        payload: payload ?? null,
        error: error ?? null,
      });
      if (insertError) {
        console.error("[supabase-store] Failed to insert activity log:", insertError.message);
      }
    } catch (err) {
      console.error("[supabase-store] Failed to insert activity log:", err);
    }
  }

  async getActivityLogs(
    eventType: string,
    dateStr?: string
  ): Promise<Array<{ created_at: string; payload: Json | null }>> {
    let query = this.db
      .from("activity_logs")
      .select("created_at, payload")
      .eq("event_type", eventType)
      .order("created_at", { ascending: false })
      .limit(500);

    if (dateStr) {
      query = query.contains("payload", { date: dateStr });
    }

    const { data, error } = await query;
    if (error) {
      console.warn("[supabase-store] Failed to read activity logs:", error.message);
      return [];
    }
    return data ?? [];
  }
}
