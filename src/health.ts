import type { Server } from "node:http";
import express from "express";
import { env } from "./config/env.js";
import { getDataStore } from "./db/datastore-provider.js";
import type { DataStore } from "./db/datastore.js";
import { redactSecrets } from "./utils/sanitize.js";

const READY_CHECK_TIMEOUT_MS = 5_000;

export interface APIErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function createAPIError(
  code: string,
  message: string,
  details?: unknown
): APIErrorBody {
  return {
    error: details === undefined ? { code, message } : { code, message, details },
  };
}

let _isShuttingDown = false;

export function setHealthShuttingDown(value: boolean): void {
  _isShuttingDown = value;
}

export function isHealthShuttingDown(): boolean {
  return _isShuttingDown;
}

/**
 * Express error-handling middleware that formats malformed JSON (400),
 * oversized payloads (413), and unexpected errors (500) using APIErrorBody.
 */
export function apiErrorMiddleware(
  err: unknown,
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? (err as { status?: unknown }).status
      : undefined;
  const errType =
    typeof err === "object" && err !== null && "type" in err
      ? (err as { type?: unknown }).type
      : undefined;

  if (err instanceof SyntaxError && status === 400) {
    res
      .status(400)
      .json(createAPIError("MALFORMED_JSON", "Request body contains invalid JSON."));
    return;
  }
  if (status === 413 || errType === "entity.too.large") {
    res
      .status(413)
      .json(createAPIError("PAYLOAD_TOO_LARGE", "Request body exceeds maximum allowed size."));
    return;
  }
  const safeErr = redactSecrets(
    err instanceof Error ? err.stack ?? err.message : String(err)
  );
  console.error("[http] Unhandled request error:", safeErr);
  res
    .status(500)
    .json(createAPIError("INTERNAL_ERROR", "An unexpected internal error occurred."));
}

/**
 * Creates the Express app with liveness and readiness endpoints.
 * @param store Optional DataStore instance for dependency injection in tests.
 */
export function createHealthApp(store?: DataStore): express.Express {
  const app = express();
  app.disable("x-powered-by");

  // OWASP Recommended Security Headers
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    next();
  });

  app.use(express.json());

  // Fast liveness probe (200 OK; 503 while shutting down so proxies drain traffic)
  app.get("/health", (_req, res) => {
    if (_isShuttingDown) {
      res.status(503).json({
        status: "shutting_down",
        service: "friday-ai-assistant",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      });
      return;
    }
    res.status(200).json({
      status: "healthy",
      service: "friday-ai-assistant",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // Deep readiness probe verifying database connectivity with timeout
  app.get("/health/ready", async (_req, res) => {
    if (_isShuttingDown) {
      res.status(503).json({
        status: "shutting_down",
        service: "friday-ai-assistant",
        database: "unknown",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      });
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const activeStore = store ?? getDataStore();
      await Promise.race([
        activeStore.getMemoryCount(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Readiness check timed out")), READY_CHECK_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      res.status(200).json({
        status: "ready",
        service: "friday-ai-assistant",
        database: "connected",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      });
    } catch (err) {
      console.error("[health] Database readiness check failed:", err);
      res.status(503).json({
        status: "unhealthy",
        service: "friday-ai-assistant",
        database: "disconnected",
        ...createAPIError("DATABASE_UNAVAILABLE", "Database check failed."),
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  app.get("/", (_req, res) => {
    res.status(200).send("FRIDAY AI Assistant is running.");
  });

  // Global boundary error handler for malformed JSON, oversized payloads, and unexpected errors
  app.use(apiErrorMiddleware);

  return app;
}

/**
 * Registers catch-all JSON 404 and error handlers. Call after mounting dynamic
 * routes (such as the Telegram webhook) so all paths follow the APIError contract.
 */
export function registerNotFoundHandler(app: express.Express): void {
  app.use((_req, res) => {
    res
      .status(404)
      .json(createAPIError("NOT_FOUND", "The requested endpoint does not exist."));
  });
  app.use(apiErrorMiddleware);
}

export interface HealthServerHandle {
  app: express.Express;
  server: Server;
}

/**
 * Starts the HTTP server for Railway / cloud health checks.
 */
export function startHealthServer(options?: {
  store?: DataStore;
  port?: number;
  onBindError?: (err: NodeJS.ErrnoException) => void;
}): HealthServerHandle {
  const app = createHealthApp(options?.store);
  const port = options?.port ?? env().HEALTH_PORT;

  const server = app.listen(port, () => {
    console.log(`🩺 Health check server listening on port ${port}`);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `⚠️ Port ${port} is already in use by another application. Please configure HEALTH_PORT in .env (e.g., HEALTH_PORT=8081).`
      );
    } else {
      console.error("Health server error:", err);
    }
    options?.onBindError?.(err);
  });

  return { app, server };
}

/**
 * Waits for a health server handle to finish binding or reject on bind error.
 */
export function waitForHealthServerReady(server: Server): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onListening = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      server.off("listening", onListening);
      server.off("error", onError);
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });
}
