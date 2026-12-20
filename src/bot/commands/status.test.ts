import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleStatus } from "./status.js";
import { InMemoryDataStore } from "../../db/in-memory-datastore.js";
import { setDataStore } from "../../db/datastore-provider.js";
import { env, setEnv } from "../../config/env.js";
import type { Context } from "grammy";

describe("handleStatus command", () => {
  let store: InMemoryDataStore;

  beforeEach(() => {
    store = new InMemoryDataStore();
    setDataStore(store);
    setEnv({
      ...env(),
      GROQ_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      DEFAULT_LLM_PROVIDER: "gemini",
    });
  });

  it("reports fallbacks as Not Configured when keys are missing", async () => {
    let sentMessage = "";
    const ctx = {
      reply: vi.fn(async (text: string) => {
        sentMessage = text;
        return {};
      }),
    } as unknown as Context;

    await handleStatus(ctx);

    expect(ctx.reply).toHaveBeenCalled();
    expect(sentMessage).toContain("• <b>Fallbacks</b>: Groq (Not Configured), OpenAI (Not Configured)");
    expect(sentMessage).toContain("• <b>AI Provider</b>: <code>gemini</code>");
    expect(sentMessage).toContain("• <b>Status</b>: 🟢 All Systems Operational");
  });

  it("reports fallbacks as Ready when respective API keys are present", async () => {
    setEnv({
      ...env(),
      GROQ_API_KEY: "gsk_test_key_123",
      OPENAI_API_KEY: "sk-proj-test_key_456",
    });

    let sentMessage = "";
    const ctx = {
      reply: vi.fn(async (text: string) => {
        sentMessage = text;
        return {};
      }),
    } as unknown as Context;

    await handleStatus(ctx);

    expect(sentMessage).toContain("• <b>Fallbacks</b>: Groq (Ready), OpenAI (Ready)");
  });

  it("reports correct model label when provider is groq", async () => {
    setEnv({
      ...env(),
      DEFAULT_LLM_PROVIDER: "groq",
      GROQ_MODEL: "llama-3.3-70b-versatile",
      GROQ_API_KEY: "gsk_test_key_123",
    });

    let sentMessage = "";
    const ctx = {
      reply: vi.fn(async (text: string) => {
        sentMessage = text;
        return {};
      }),
    } as unknown as Context;

    await handleStatus(ctx);

    expect(sentMessage).toContain("• <b>AI Provider</b>: <code>groq</code> (llama-3.3-70b-versatile)");
    expect(sentMessage).toContain("• <b>Fallbacks</b>: Groq (Ready), OpenAI (Not Configured)");
  });

  it("reports degraded status if database throws an error", async () => {
    vi.spyOn(store, "getMemoryCount").mockRejectedValueOnce(new Error("Connection refused"));

    let sentMessage = "";
    const ctx = {
      reply: vi.fn(async (text: string) => {
        sentMessage = text;
        return {};
      }),
    } as unknown as Context;

    await handleStatus(ctx);

    expect(sentMessage).toContain("⚠️ Degraded (Database Unreachable)");
    expect(sentMessage).toContain("🔴 Disconnected (Connection refused)");
  });

  it("reports configured OPENAI_MODEL when provider is openai and resolved Gemini model when retired", async () => {
    setEnv({
      ...env(),
      DEFAULT_LLM_PROVIDER: "openai",
      OPENAI_MODEL: "gpt-4.1",
      OPENAI_API_KEY: "sk-proj-test_key_456",
    });

    let sentMessage = "";
    const ctx = {
      reply: vi.fn(async (text: string) => {
        sentMessage = text;
        return {};
      }),
    } as unknown as Context;

    await handleStatus(ctx);
    expect(sentMessage).toContain("• <b>AI Provider</b>: <code>openai</code> (gpt-4.1)");

    setEnv({
      ...env(),
      DEFAULT_LLM_PROVIDER: "gemini",
      GEMINI_MODEL: "gemini-2.0-flash",
    });

    await handleStatus(ctx);
    expect(sentMessage).toContain("• <b>AI Provider</b>: <code>gemini</code> (gemini-3.5-flash-lite)");
  });
});
