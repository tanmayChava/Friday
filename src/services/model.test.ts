import { describe, it, expect, beforeEach } from "vitest";
import {
  isRetriableModelError,
  getFallbackChain,
  resolveGeminiModel,
  getModel,
  runWithModelFailover,
} from "./model.service.js";
import { resetDailyUsage, getDailyUsage } from "./cost-tracker.service.js";
import { setAlertDispatcher, resetAlertRateLimits } from "./alert.service.js";
import { env, setEnv, DEFAULT_GEMINI_MODEL, DEFAULT_GROQ_MODEL } from "../config/env.js";

describe("model.service", () => {
  const baseEnv = env();

  beforeEach(() => {
    setEnv({ ...baseEnv });
  });

  describe("resolveGeminiModel", () => {
    it("preserves modern Gemini 2.5 Flash model", () => {
      expect(resolveGeminiModel("gemini-2.5-flash")).toBe("gemini-2.5-flash");
    });

    it("migrates retired 2.0 models to default Flash", () => {
      expect(resolveGeminiModel("gemini-2.0-flash")).toBe(DEFAULT_GEMINI_MODEL);
      expect(resolveGeminiModel("gemini-2.0-flash-lite")).toBe(DEFAULT_GEMINI_MODEL);
    });
  });

  describe("isRetriableModelError", () => {
    it("returns true for 429 rate limit or quota exceeded", () => {
      expect(isRetriableModelError(new Error("429 Too Many Requests"))).toBe(true);
      expect(isRetriableModelError(new Error("Resource exhausted: quota exceeded"))).toBe(true);
      expect(isRetriableModelError({ status: 429 })).toBe(true);
      expect(isRetriableModelError({ statusCode: 429 })).toBe(true);
    });

    it("returns true for 5xx upstream outages", () => {
      expect(isRetriableModelError(new Error("500 Internal Server Error"))).toBe(true);
      expect(isRetriableModelError(new Error("503 Service Unavailable"))).toBe(true);
      expect(isRetriableModelError(new Error("502 Bad Gateway"))).toBe(true);
      expect(isRetriableModelError(new Error("504 Gateway Timeout"))).toBe(true);
      expect(isRetriableModelError({ status: 503 })).toBe(true);
      expect(isRetriableModelError({ statusCode: 500 })).toBe(true);
      expect(isRetriableModelError({ statusCode: 502 })).toBe(true);
      expect(isRetriableModelError({ statusCode: 503 })).toBe(true);
      expect(isRetriableModelError({ statusCode: 504 })).toBe(true);
    });

    it("returns true for network connection failures and timeouts", () => {
      expect(isRetriableModelError(new Error("fetch failed"))).toBe(true);
      expect(isRetriableModelError(new Error("connect ETIMEDOUT"))).toBe(true);
      expect(isRetriableModelError(new Error("read ECONNRESET"))).toBe(true);
      expect(isRetriableModelError(new Error("LLM response timed out after 60s"))).toBe(true);
      expect(isRetriableModelError(new Error("This operation was aborted"))).toBe(true);
      expect(isRetriableModelError(new Error("User location is not supported for the API use."))).toBe(true);
      expect(
        isRetriableModelError({ status: 400, message: "User location is not supported for the API use." })
      ).toBe(true);
    });

    it("returns false for non-retriable client and syntax errors", () => {
      expect(isRetriableModelError(new Error("400 Bad Request: Invalid tool parameter"))).toBe(false);
      expect(isRetriableModelError(new Error("SyntaxError: Unexpected token"))).toBe(false);
      expect(isRetriableModelError({ status: 400 })).toBe(false);
      expect(isRetriableModelError({ statusCode: 400 })).toBe(false);
      expect(isRetriableModelError(null)).toBe(false);
      expect(isRetriableModelError(undefined)).toBe(false);
    });
  });

  describe("getFallbackChain", () => {
    it("returns empty array when no fallback keys are set", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "gemini",
        GROQ_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
      });

      const chain = getFallbackChain();
      expect(chain).toEqual([]);
    });

    it("returns Groq and OpenAI when both keys are present and Gemini is primary", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "gemini",
        GROQ_API_KEY: "gsk_test_key",
        GROQ_MODEL: "llama-3.3-70b-versatile",
        OPENAI_API_KEY: "sk-openai-key",
      });

      const chain = getFallbackChain();
      expect(chain.length).toBe(2);
      expect(chain[0].provider).toBe("Groq");
      expect(chain[0].modelName).toBe("llama-3.3-70b-versatile");
      expect(chain[1].provider).toBe("OpenAI");
      expect(chain[1].modelName).toBe("gpt-4o");
    });

    it("includes Gemini in fallback chain and excludes Groq if Groq is primary provider", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "groq",
        GROQ_API_KEY: "gsk_test_key",
        OPENAI_API_KEY: "sk-openai-key",
      });

      const chain = getFallbackChain("groq");
      expect(chain.length).toBe(2);
      expect(chain[0].provider).toBe("Gemini");
      expect(chain[1].provider).toBe("OpenAI");
    });

    it("includes Gemini in fallback chain and excludes OpenAI if OpenAI is primary provider", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "openai",
        GROQ_API_KEY: "gsk_test_key",
        OPENAI_API_KEY: "sk-openai-key",
      });

      const chain = getFallbackChain("openai");
      expect(chain.length).toBe(2);
      expect(chain[0].provider).toBe("Gemini");
      expect(chain[1].provider).toBe("Groq");
    });
  });

  describe("getModel", () => {
    it("initializes Groq model when provider is groq and key is provided", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "groq",
        GROQ_API_KEY: "gsk_mock_groq_key",
      });

      const model = getModel("groq");
      expect(model).toBeDefined();
      expect(model.modelId).toBe(DEFAULT_GROQ_MODEL);
    });

    it("does not include Gemini in fallback chain when groq is default without GROQ_API_KEY", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "groq",
        GROQ_API_KEY: undefined,
        OPENAI_API_KEY: "sk-openai-key",
      });

      const chain = getFallbackChain();
      expect(chain.map((c) => c.provider)).toEqual(["OpenAI"]);
    });

    it("treats primaryProvider comparison case-insensitively in getFallbackChain", () => {
      setEnv({
        ...baseEnv,
        DEFAULT_LLM_PROVIDER: "gemini",
        GROQ_API_KEY: "gsk_test_key",
      });

      const chain = getFallbackChain("Gemini");
      expect(chain.map((c) => c.provider)).toEqual(["Groq"]);
    });
  });

  describe("runWithModelFailover", () => {
    it("fails over on retriable error and counts quota per attempt", async () => {
      resetDailyUsage();
      setEnv({ ...baseEnv, DAILY_LLM_CALL_CAP: 10 });
      const primary = { modelId: "primary" } as any;
      const fallback = { modelId: "fallback" } as any;

      const outcome = await runWithModelFailover(
        async (model) => {
          if (model === primary) throw new Error("503 Service Unavailable");
          return "fallback-ok";
        },
        {
          model: primary,
          fallbacks: [{ provider: "Groq", modelName: "llama-3.3-70b-versatile", model: fallback }],
        }
      );

      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.value).toBe("fallback-ok");
        expect(outcome.isFallback).toBe(true);
        expect(outcome.provider).toBe("Groq");
      }
      expect(getDailyUsage("llm").count).toBe(2);
    });

    it("stops immediately on non-retriable error without invoking fallbacks", async () => {
      resetDailyUsage();
      const primary = { modelId: "primary" } as any;
      const fallback = { modelId: "fallback" } as any;
      let fallbackCalled = false;

      const outcome = await runWithModelFailover(
        async (model) => {
          if (model === primary) throw { status: 400, message: "Bad request" };
          fallbackCalled = true;
          return "never";
        },
        {
          model: primary,
          fallbacks: [{ provider: "OpenAI", modelName: "gpt-4o", model: fallback }],
        }
      );

      expect(outcome.ok).toBe(false);
      expect(fallbackCalled).toBe(false);
      if (!outcome.ok && outcome.reason === "failed") {
        expect(outcome.isRetriable).toBe(false);
      }
    });

    it("returns quota_exceeded when reserve leaves no room", async () => {
      resetDailyUsage();
      setEnv({ ...baseEnv, DAILY_LLM_CALL_CAP: 10 });
      let ran = false;

      const outcome = await runWithModelFailover(
        async () => {
          ran = true;
          return "nope";
        },
        {
          model: { modelId: "primary" } as any,
          quotaReserve: 10,
        }
      );

      expect(ran).toBe(false);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toBe("quota_exceeded");
      }
    });

    it("dispatches all_models_down alert when enabled and all retriable attempts fail", async () => {
      resetDailyUsage();
      resetAlertRateLimits();
      const alerts: string[] = [];
      setAlertDispatcher({
        async sendAlert(msg) {
          alerts.push(msg);
        },
      });
      try {
        const outcome = await runWithModelFailover(
          async () => {
            throw new Error("503 Service Unavailable");
          },
          {
            model: { modelId: "primary" } as any,
            alertOnAllDown: true,
          }
        );
        expect(outcome.ok).toBe(false);
        expect(alerts.length).toBe(1);
        expect(alerts[0]).toContain("all_models_down");
      } finally {
        setAlertDispatcher(null);
      }
    });

    it("does not emit all_models_down alert when deadline expires before any candidate runs", async () => {
      resetDailyUsage();
      resetAlertRateLimits();
      const alerts: string[] = [];
      setAlertDispatcher({
        async sendAlert(msg) {
          alerts.push(msg);
        },
      });
      try {
        const outcome = await runWithModelFailover(
          async () => "never",
          {
            model: { modelId: "primary" } as any,
            timeoutMs: 0,
            alertOnAllDown: true,
          }
        );
        expect(outcome.ok).toBe(false);
        expect(alerts).toEqual([]);
      } finally {
        setAlertDispatcher(null);
      }
    });
  });
});
