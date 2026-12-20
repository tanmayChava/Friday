import { describe, it, expect, vi } from "vitest";
import { SupabaseDataStore } from "./supabase-datastore.js";

describe("SupabaseDataStore - getOrCreateConversation", () => {
  it("returns existing active conversation if found within 24h", async () => {
    const existingId = "existing-conv-123";
    const mockQueryBuilder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: existingId }, error: null }),
    };

    const mockClient: any = {
      from: vi.fn().mockReturnValue(mockQueryBuilder),
    };

    const store = new SupabaseDataStore(mockClient);
    const convId = await store.getOrCreateConversation(12345);

    expect(convId).toBe(existingId);
    expect(mockClient.from).toHaveBeenCalledWith("conversations");
    expect(mockQueryBuilder.eq).toHaveBeenCalledWith("telegram_chat_id", 12345);
    expect(mockQueryBuilder.eq).toHaveBeenCalledWith("is_active", true);
  });

  it("archives stale active conversations and creates new one when none active in 24h", async () => {
    const newConvId = "new-conv-456";

    const mockFindBuilder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    const mockUpdateBuilder: any = {
      eq: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
    };

    const mockInsertBuilder: any = {
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: { id: newConvId }, error: null }),
    };

    let callCount = 0;
    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        callCount++;
        if (callCount === 1) {
          return mockFindBuilder;
        }
        if (callCount === 2) {
          return {
            update: vi.fn().mockReturnValue(mockUpdateBuilder),
          };
        }
        return {
          insert: vi.fn().mockReturnValue(mockInsertBuilder),
        };
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const convId = await store.getOrCreateConversation(12345);

    expect(convId).toBe(newConvId);
    expect(mockClient.from).toHaveBeenCalledWith("conversations");
  });

  it("recovers gracefully from unique constraint 'oneactiveconv' violation and returns active conversation", async () => {
    const activeConvId = "concurrently-created-conv-789";

    const mockFindInitial: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    const mockUpdateBuilder: any = {
      eq: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
    };

    // Simulate Postgres throwing unique constraint violation on insert
    const mockInsertBuilder: any = {
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: {
          code: "23505",
          message: 'duplicate key value violates unique constraint "oneactiveconv"',
        },
      }),
    };

    // Recovery query to fetch the currently active conversation within 24h
    const mockRecoveryBuilder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: activeConvId }, error: null }),
    };

    let callCount = 0;
    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        callCount++;
        if (callCount === 1) return mockFindInitial;
        if (callCount === 2) return { update: vi.fn().mockReturnValue(mockUpdateBuilder) };
        if (callCount === 3) return { insert: vi.fn().mockReturnValue(mockInsertBuilder) };
        if (callCount === 4) return mockRecoveryBuilder;
        return mockFindInitial;
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const convId = await store.getOrCreateConversation(12345);

    expect(convId).toBe(activeConvId);
  });
});

describe("SupabaseDataStore - listSessions", () => {
  it("uses exact HEAD count queries for message counts without downloading all message rows", async () => {
    const mockSessions = [
      {
        id: "conv-1",
        telegram_chat_id: 12345,
        title: "Session 1",
        summary: null,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ];

    const mockConvQuery: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: mockSessions, error: null }),
    };

    const mockCountQuery: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ count: 42, error: null }),
    };

    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "conversations") return mockConvQuery;
        if (table === "messages") return mockCountQuery;
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const sessions = await store.listSessions(12345);

    expect(sessions.length).toBe(1);
    expect(sessions[0].messageCount).toBe(42);
    expect(mockCountQuery.select).toHaveBeenCalledWith("id", { count: "exact", head: true });
    expect(mockCountQuery.eq).toHaveBeenCalledWith("conversation_id", "conv-1");
  });
});

describe("SupabaseDataStore - clearConversation", () => {
  it("logs conversation_cleared activity even when userId is omitted", async () => {
    const mockUpdateBuilder: any = {
      eq: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
    };

    const mockInsertBuilder: any = {
      insert: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "conversations") {
          return {
            update: vi.fn().mockReturnValue(mockUpdateBuilder),
          };
        }
        if (table === "activity_logs") {
          return mockInsertBuilder;
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await store.clearConversation(98765);

    expect(mockClient.from).toHaveBeenCalledWith("conversations");
    expect(mockUpdateBuilder.eq).toHaveBeenCalledWith("telegram_chat_id", 98765);
    expect(mockUpdateBuilder.eq).toHaveBeenCalledWith("is_active", true);

    expect(mockClient.from).toHaveBeenCalledWith("activity_logs");
    expect(mockInsertBuilder.insert).toHaveBeenCalledWith({
      user_id: null,
      event_type: "conversation_cleared",
      payload: { chat_id: 98765 },
      error: null,
    });
  });

  it("logs conversation_cleared activity with userId when provided", async () => {
    const mockUpdateBuilder: any = {
      eq: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(),
      then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
    };

    const mockInsertBuilder: any = {
      insert: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "conversations") {
          return {
            update: vi.fn().mockReturnValue(mockUpdateBuilder),
          };
        }
        if (table === "activity_logs") {
          return mockInsertBuilder;
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await store.clearConversation(98765, 42);

    expect(mockInsertBuilder.insert).toHaveBeenCalledWith({
      user_id: 42,
      event_type: "conversation_cleared",
      payload: { chat_id: 98765 },
      error: null,
    });
  });
});

describe("SupabaseDataStore - Health Counts & Session Messages", () => {
  it("getMemoryCount throws when Supabase returns a database error", async () => {
    const mockQuery: any = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: any) =>
        Promise.resolve({ count: null, error: { message: "connection timeout" } }).then(resolve),
    };
    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue(mockQuery),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.getMemoryCount()).rejects.toThrow(/connection timeout/i);
  });

  it("getMemoryCount filters active memories when userId is provided", async () => {
    const mockQuery: any = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: any) => Promise.resolve({ count: 7, error: null }).then(resolve),
    };
    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue(mockQuery),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const count = await store.getMemoryCount(12345);
    expect(count).toBe(7);
    expect(mockQuery.eq).toHaveBeenCalledWith("user_id", 12345);
    expect(mockQuery.eq).toHaveBeenCalledWith("is_active", true);
  });

  it("getActiveReminderCount throws when Supabase returns a database error", async () => {
    const mockQuery: any = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: any) =>
        Promise.resolve({ count: null, error: { message: "permission denied" } }).then(resolve),
    };
    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue(mockQuery),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.getActiveReminderCount()).rejects.toThrow(/permission denied/i);
  });

  it("getSessionMessages retrieves the most recent N messages in chronological order", async () => {
    const descRows = [
      { id: "m3", role: "user", content: "Latest", created_at: "2026-11-29T10:03:00Z" },
      { id: "m2", role: "assistant", content: "Middle", created_at: "2026-11-29T10:02:00Z" },
    ];
    const mockQuery: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: descRows, error: null }),
    };
    const mockClient: any = {
      from: vi.fn().mockReturnValue(mockQuery),
    };

    const store = new SupabaseDataStore(mockClient);
    const msgs = await store.getSessionMessages("conv-1", 2);

    expect(mockQuery.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(msgs.map((m) => m.id)).toEqual(["m2", "m3"]);
  });

  it("markDailyBriefingSent and upsertUserProfile throw when Supabase returns an error", async () => {
    const mockErrorQuery: any = {
      eq: vi.fn().mockReturnThis(),
      then: (resolve: any) =>
        Promise.resolve({ error: { message: "RLS violation" } }).then(resolve),
    };
    const mockClient: any = {
      from: vi.fn().mockImplementation(() => ({
        update: vi.fn().mockReturnValue(mockErrorQuery),
        upsert: vi.fn().mockResolvedValue({ error: { message: "upsert failed" } }),
      })),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.markDailyBriefingSent(1, "2026-11-29")).rejects.toThrow(/RLS violation/i);
    await expect(store.upsertUserProfile({ id: 1, briefing_time: "08:00" })).rejects.toThrow(
      /upsert failed/i
    );
  });
});

describe("SupabaseDataStore - Regression Fixes", () => {
  it("getOrCreateConversation throws on findError instead of archiving active conversation", async () => {
    const updateSpy = vi.fn();
    const mockFindError: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "DB read timeout" } }),
    };

    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        ...mockFindError,
        update: updateSpy,
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.getOrCreateConversation(12345)).rejects.toThrow(/DB read timeout/i);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("switchActiveSession validates target exists before deactivating active sessions", async () => {
    const updateSpy = vi.fn();
    const mockTargetLookup: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        ...mockTargetLookup,
        update: updateSpy,
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.switchActiveSession(12345, "non-existent-id")).rejects.toThrow(/Not found/i);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("updateSessionTitle throws when session does not exist", async () => {
    const mockUpdateQuery: any = {
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    };
    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        update: vi.fn().mockReturnValue(mockUpdateQuery),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    await expect(store.updateSessionTitle("missing-id", "Title")).rejects.toThrow(/not found/i);
  });

  it("getOldMessages paginates across 1000-row pages without starving newer conversations", async () => {
    const page1 = Array.from({ length: 1000 }, () => ({ conversation_id: "conv-stuck" }));
    const page2 = [{ conversation_id: "conv-newer" }];

    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnThis(),
        is: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi
          .fn()
          .mockResolvedValueOnce({ data: page1, error: null })
          .mockResolvedValueOnce({ data: page2, error: null }),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const convs = await store.getOldMessages(new Date().toISOString(), 10);
    expect(convs.map((c) => c.conversation_id)).toEqual(["conv-stuck", "conv-newer"]);
  });

  it("listMemories paginates in 1000-row batches when limit > 1000", async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ id: `m-${i}` }));
    const page2 = Array.from({ length: 200 }, (_, i) => ({ id: `m-${1000 + i}` }));

    const mockClient: any = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi
          .fn()
          .mockResolvedValueOnce({ data: page1, error: null })
          .mockResolvedValueOnce({ data: page2, error: null }),
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const memories = await store.listMemories(100, 5000);
    expect(memories.length).toBe(1200);
  });

  it("getContextMessages excludes messages created before conversation_cleared", async () => {
    const clearTime = "2026-12-01T10:00:00.000Z";
    const gtSpy = vi.fn().mockReturnThis();

    const mockClient: any = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "conversations") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            neq: vi.fn().mockReturnThis(),
            gte: vi.fn().mockReturnThis(),
            lte: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi
              .fn()
              .mockResolvedValueOnce({
                data: { telegram_chat_id: 123, created_at: "2026-12-01T09:00:00.000Z" },
                error: null,
              })
              .mockResolvedValueOnce({ data: null, error: null }),
          };
        }
        if (table === "activity_logs") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            contains: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { created_at: clearTime }, error: null }),
          };
        }
        if (table === "messages") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            gt: gtSpy,
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      }),
    };

    const store = new SupabaseDataStore(mockClient);
    const msgs = await store.getContextMessages("conv-cleared", 20);
    expect(msgs).toEqual([]);
    expect(gtSpy).toHaveBeenCalledWith("created_at", clearTime);
  });
});
