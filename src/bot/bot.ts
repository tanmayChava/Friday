import { Bot } from "grammy";
import { env } from "../config/env.js";
import { chatScopeMiddleware } from "./middlewares/chat-scope.js";
import { authMiddleware } from "./middlewares/auth.js";
import { errorHandler } from "./middlewares/error.js";
import { handleStart } from "./commands/start.js";
import { handleHelp } from "./commands/help.js";
import { handleReminders } from "./commands/reminders.js";
import { handleRemember } from "./commands/remember.js";
import { handleMemories } from "./commands/memories.js";
import { handleSearch } from "./commands/search.js";
import { handleStatus } from "./commands/status.js";
import { handleClear } from "./commands/clear.js";
import { handleBriefing } from "./commands/briefing.js";
import { handleSessions } from "./commands/sessions.js";
import { handleHistory } from "./commands/history.js";
import { getAssistantEngine, AssistantEngine } from "../services/agent.service.js";
import { getScheduler, ProactiveScheduler, TelegramDispatcher } from "../services/scheduler.service.js";
import { registerCallbacks } from "./callbacks/index.js";
import { chunkMarkdownAsHtml, replyHtmlSafe } from "../utils/telegram.js";
import { escapeHtml, redactSecrets } from "../utils/sanitize.js";

export interface BotFactoryOptions {
  token?: string;
  assistantEngine?: AssistantEngine;
  scheduler?: ProactiveScheduler;
}

export function createBot(options: BotFactoryOptions = {}): Bot {
  const token = options.token ?? env().TELEGRAM_BOT_TOKEN;
  const bot = new Bot(token);
  const engine = options.assistantEngine ?? getAssistantEngine();
  const scheduler = options.scheduler ?? getScheduler();

  // Per-chat turn serialization so concurrent webhook messages don't race on history/context
  const chatLocks = new Map<number, Promise<void>>();
  const withChatLock = async (chatId: number, fn: () => Promise<void>): Promise<void> => {
    const previous = chatLocks.get(chatId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    chatLocks.set(chatId, chained);
    try {
      await previous;
      await fn();
    } finally {
      release();
      if (chatLocks.get(chatId) === chained) {
        chatLocks.delete(chatId);
      }
    }
  };

  // Wire dispatcher and scheduler to engine so interactive confirmations and briefing updates stay aligned
  const dispatcher = new TelegramDispatcher(bot);
  engine.setDispatcher(dispatcher);
  engine.setScheduler(scheduler);

  // Global error boundary
  bot.catch(errorHandler);

  // Ingress chat-scope guard (drops non-private chats)
  bot.use(chatScopeMiddleware);

  // Security whitelist middleware (ADR-0001)
  bot.use(authMiddleware);

  // Direct slash commands
  bot.command("start", handleStart);
  bot.command("help", handleHelp);
  bot.command("briefing", handleBriefing);
  bot.command("reminders", handleReminders);
  bot.command("remember", handleRemember);
  bot.command("memories", handleMemories);
  bot.command("search", handleSearch);
  bot.command("status", handleStatus);
  bot.command("clear", handleClear);
  bot.command("sessions", handleSessions);
  bot.command("history", handleHistory);

  // Interactive callback query handlers (modularized in ./callbacks/)
  registerCallbacks(bot, scheduler);

  // Polite response for unsupported non-text media instead of silent drop
  bot.on(
    [
      "message:voice",
      "message:audio",
      "message:photo",
      "message:document",
      "message:video",
      "message:sticker",
    ],
    async (ctx) => {
      await replyHtmlSafe(
        ctx,
        "I currently handle <b>text messages</b> only, Boss. Please type out your request and I'll jump right on it."
      );
    }
  );

  // Natural language message handler (core reasoning loop)
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    const chatId = ctx.chat.id;

    // Non-blocking typing indicator while agent processes
    void ctx.replyWithChatAction("typing").catch(() => {});
    const interval = setInterval(() => {
      void ctx.replyWithChatAction("typing").catch(() => {});
    }, 4000);

    try {
      await withChatLock(chatId, async () => {
        const response = await engine.reply(chatId, text);
        const htmlChunks = chunkMarkdownAsHtml(response);
        for (const chunk of htmlChunks) {
          await replyHtmlSafe(ctx, chunk, {
            link_preview_options: { is_disabled: true },
          });
        }
      });
    } catch (error) {
      console.error("[bot:agent] Failed to generate response:", error);
      const errMsg = redactSecrets(error instanceof Error ? error.message : "Unknown error").slice(0, 1200);
      await replyHtmlSafe(
        ctx,
        `⚠️ <b>Encountered an issue processing that:</b> ${escapeHtml(errMsg)}\n\nPlease try again or ask with more specifics, Boss.`
      );
    } finally {
      clearInterval(interval);
    }
  });

  return bot;
}
