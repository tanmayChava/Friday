import { timingSafeEqual } from "node:crypto";
import { validateEnv } from "./config/env.js";
import { createBot } from "./bot/bot.js";
import { initScheduler } from "./services/scheduler.service.js";
import {
  startHealthServer,
  setHealthShuttingDown,
  waitForHealthServerReady,
  registerNotFoundHandler,
} from "./health.js";
import { webhookCallback } from "grammy";
import { setAlertDispatcher } from "./services/alert.service.js";
import { redactSecrets } from "./utils/sanitize.js";
import { sendHtmlWithFallback } from "./utils/telegram.js";

const WEBHOOK_DEDUP_TTL_MS = 10 * 60_000;
const WEBHOOK_DEDUP_MAX_SIZE = 500;
const WEBHOOK_TIMEOUT_MS = 55_000;

/**
 * Bounded TTL cache for Telegram update_id deduplication in webhook mode.
 */
function createUpdateIdDeduplicator() {
  const seen = new Map<number, number>();
  return {
    isDuplicate(updateId: number): boolean {
      const now = Date.now();
      for (const [id, ts] of seen) {
        if (now - ts > WEBHOOK_DEDUP_TTL_MS) {
          seen.delete(id);
        } else {
          break;
        }
      }
      if (seen.has(updateId)) {
        return true;
      }
      seen.set(updateId, now);
      if (seen.size > WEBHOOK_DEDUP_MAX_SIZE) {
        const oldestKey = seen.keys().next().value;
        if (oldestKey !== undefined) {
          seen.delete(oldestKey);
        }
      }
      return false;
    },
  };
}

async function main() {
  console.log("🚀 Initializing FRIDAY AI Assistant...");

  // 0. Guard against silent crashes / unhandled promise rejections
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    console.error("[process] Unhandled rejection:", redactSecrets(msg));
  });
  process.on("uncaughtException", (err) => {
    console.error("[process] Uncaught exception:", redactSecrets(err.stack ?? err.message));
    process.exit(1);
  });

  // 1. Validate environment configuration (fail fast)
  const envConfig = validateEnv();

  // 2. Start health check server FIRST so cloud probes pass during init and bind errors fail fast
  const { app: healthApp, server: healthServer } = startHealthServer();
  await waitForHealthServerReady(healthServer);

  // 3. Initialize Telegram Bot
  const bot = createBot();

  // 4. Register graceful shutdown handlers before async scheduler initialization
  let scheduler: Awaited<ReturnType<typeof initScheduler>> | undefined;
  let isShuttingDown = false;
  const handleShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    setHealthShuttingDown(true);
    console.log(`\n🛑 Received ${signal}. Shutting down FRIDAY gracefully...`);
    try {
      if (scheduler) {
        scheduler.stop();
        if (typeof scheduler.drain === "function") {
          await scheduler.drain(8_000);
        }
      }
      if (!envConfig.WEBHOOK_URL) {
        await bot.stop();
      }
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          console.warn("Shutdown drain timeout reached; closing remaining connections.");
          resolve();
        }, 10_000);
        forceTimer.unref();
        healthServer.close((err) => {
          clearTimeout(forceTimer);
          if (err) console.warn("Error closing health server:", err);
          resolve();
        });
      });
      console.log("👋 FRIDAY shut down safely.");
      process.exit(0);
    } catch (err) {
      console.error("Error during shutdown:", redactSecrets(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void handleShutdown("SIGINT"));
  process.on("SIGTERM", () => void handleShutdown("SIGTERM"));

  // 5. Connect alert dispatcher for critical rate-limited Telegram alerts
  setAlertDispatcher({
    async sendAlert(message: string) {
      await sendHtmlWithFallback(
        bot.api,
        envConfig.TELEGRAM_ALLOWED_USER_ID,
        redactSecrets(message)
      );
    },
  });

  // 6. Initialize background scheduler (reminders & daily briefing)
  scheduler = await initScheduler(bot);

  // 7. Start bot in Webhook or Long Polling mode
  if (envConfig.WEBHOOK_URL) {
    console.log(`🌐 Configuring Webhook mode with URL: ${envConfig.WEBHOOK_URL}`);
    const webhookPath = "/telegram-webhook";
    const webhookSecret = envConfig.TELEGRAM_WEBHOOK_SECRET;
    const deduplicator = createUpdateIdDeduplicator();

    const isValidWebhookSecret = (provided: string | undefined, expected: string | undefined): boolean => {
      if (!expected || !provided) return false;
      const providedBuf = Buffer.from(provided);
      const expectedBuf = Buffer.from(expected);
      if (providedBuf.length !== expectedBuf.length) return false;
      return timingSafeEqual(providedBuf, expectedBuf);
    };

    // Deduplicate retried Telegram webhook deliveries only AFTER verifying the webhook secret
    // so unauthenticated callers cannot poison the deduplication cache.
    healthApp.use(webhookPath, (req, res, next) => {
      if (req.method !== "POST") {
        next();
        return;
      }
      const headerToken = req.header("x-telegram-bot-api-secret-token");
      if (!isValidWebhookSecret(headerToken, webhookSecret)) {
        next();
        return;
      }
      const updateId = req.body?.update_id;
      if (typeof updateId === "number" && Number.isInteger(updateId) && deduplicator.isDuplicate(updateId)) {
        res.status(200).send("OK");
        return;
      }
      next();
    });

    healthApp.use(
      webhookPath,
      webhookCallback(bot, "express", {
        secretToken: webhookSecret,
        // Stay below Telegram/proxy ~60s delivery timeout to prevent replay storms
        timeoutMilliseconds: WEBHOOK_TIMEOUT_MS,
        onTimeout: "return",
      })
    );

    registerNotFoundHandler(healthApp);

    const webhookBaseUrl = envConfig.WEBHOOK_URL.replace(/\/+$/, "");
    await bot.api.setWebhook(`${webhookBaseUrl}${webhookPath}`, {
      allowed_updates: ["message", "callback_query"],
      secret_token: webhookSecret,
    });

    console.log(`✅ Webhook set to: ${webhookBaseUrl}${webhookPath}`);
  } else {
    registerNotFoundHandler(healthApp);
    console.log("⚡ Starting FRIDAY in Long Polling mode (dev / standalone)...");
    try {
      const webhookInfo = await bot.api.getWebhookInfo();
      if (webhookInfo.url) {
        if (process.env.FORCE_DELETE_WEBHOOK === "true") {
          console.warn(
            `⚠️ FORCE_DELETE_WEBHOOK=true: Removing active webhook (${webhookInfo.url}) to enable local polling.`
          );
          await bot.api.deleteWebhook({ drop_pending_updates: false });
        } else {
          throw new Error(
            `Active webhook detected at "${webhookInfo.url}". Refusing to start Long Polling ` +
              `because Telegram will reject it with 409 Conflict. Set WEBHOOK_URL for webhook mode ` +
              `or FORCE_DELETE_WEBHOOK=true to intentionally remove the webhook.`
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("Refusing to start Long Polling")) {
        throw err;
      }
      console.warn("⚠️ Could not check/clear existing webhook before polling:", redactSecrets(err instanceof Error ? err.message : String(err)));
    }
    await bot.start({
      allowed_updates: ["message", "callback_query"],
      onStart: (botInfo) => {
        console.log(`✅ FRIDAY (@${botInfo.username}) is live and listening!`);
      },
    });
  }
}

main().catch((err) => {
  console.error("💥 Fatal error during FRIDAY startup:", redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err)));
  process.exit(1);
});
