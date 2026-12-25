import { describe, it, expect } from "vitest";
import { createHealthApp, registerNotFoundHandler, startHealthServer } from "./health.js";
import { InMemoryDataStore } from "./db/in-memory-datastore.js";
import type { Express } from "express";

function invokeApp(app: Express, method: string, url: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    let statusCode = 200;
    let responseBody: any = null;

    const req = {
      method,
      url,
      headers: {},
      get(header: string) {
        return (this.headers as Record<string, string>)[header.toLowerCase()];
      },
      header(header: string) {
        return this.get(header);
      },
    };

    const res = {
      statusCode: 200,
      status(code: number) {
        statusCode = code;
        this.statusCode = code;
        return this;
      },
      json(body: any) {
        responseBody = body;
        resolve({ status: statusCode, body: responseBody });
        return this;
      },
      send(text: string) {
        responseBody = text;
        resolve({ status: statusCode, body: responseBody });
        return this;
      },
      setHeader() {
        return this;
      },
      end() {
        resolve({ status: statusCode, body: responseBody });
        return this;
      },
    };

    try {
      (app as any).handle(req as any, res as any, (err: any) => {
        if (err) reject(err);
        else resolve({ status: statusCode, body: responseBody });
      });
    } catch (err) {
      reject(err);
    }
  });
}

describe("Health Server Endpoints", () => {
  it("GET /health returns 200 and healthy status (liveness)", async () => {
    const store = new InMemoryDataStore();
    const app = createHealthApp(store);

    const { status, body } = await invokeApp(app, "GET", "/health");
    expect(status).toBe(200);
    expect(body.status).toBe("healthy");
    expect(body.service).toBe("friday-ai-assistant");
    expect(typeof body.uptime).toBe("number");
  });

  it("GET /health/ready returns 200 and database connected when store is healthy", async () => {
    const store = new InMemoryDataStore();
    const app = createHealthApp(store);

    const { status, body } = await invokeApp(app, "GET", "/health/ready");
    expect(status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.database).toBe("connected");
  });

  it("GET /health/ready returns 503 and database disconnected when store query throws", async () => {
    const store = new InMemoryDataStore();
    // Simulate broken database connection
    store.getMemoryCount = async () => {
      throw new Error("Connection pool timeout");
    };

    const app = createHealthApp(store);

    const { status, body } = await invokeApp(app, "GET", "/health/ready");
    expect(status).toBe(503);
    expect(body.status).toBe("unhealthy");
    expect(body.database).toBe("disconnected");
    expect(body.error).toEqual({
      code: "DATABASE_UNAVAILABLE",
      message: "Database check failed.",
    });
    expect(JSON.stringify(body)).not.toContain("Connection pool timeout");
  });

  it("handles oversized payloads (413) and unexpected errors (500) with structured APIError", () => {
    const app = createHealthApp(new InMemoryDataStore());
    const errorMiddleware = (app as any)._router.stack.find(
      (layer: any) => layer.handle?.length === 4
    )?.handle;
    expect(errorMiddleware).toBeDefined();

    const makeRes = () => {
      const state = { status: 0, body: null as any, headersSent: false };
      return {
        state,
        res: {
          headersSent: false,
          status(code: number) {
            state.status = code;
            return this;
          },
          json(data: any) {
            state.body = data;
            return this;
          },
        },
      };
    };

    const payloadTooLarge = makeRes();
    errorMiddleware({ status: 413, type: "entity.too.large" }, {}, payloadTooLarge.res, () => {});
    expect(payloadTooLarge.state.status).toBe(413);
    expect(payloadTooLarge.state.body).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds maximum allowed size.",
      },
    });

    const unexpected = makeRes();
    errorMiddleware(new Error("sensitive db password"), {}, unexpected.res, () => {});
    expect(unexpected.state.status).toBe(500);
    expect(unexpected.state.body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected internal error occurred.",
      },
    });
    expect(JSON.stringify(unexpected.state.body)).not.toContain("sensitive db password");
  });

  it("handles errors thrown by routes mounted after createHealthApp via registerNotFoundHandler", () => {
    const app = createHealthApp(new InMemoryDataStore());
    registerNotFoundHandler(app);

    const errorMiddlewares = (app as any)._router.stack.filter(
      (layer: any) => layer.handle?.length === 4
    );
    expect(errorMiddlewares.length).toBeGreaterThanOrEqual(2);
  });

  it("returns structured 404 NOT_FOUND for unknown routes after registerNotFoundHandler", async () => {
    const app = createHealthApp(new InMemoryDataStore());
    registerNotFoundHandler(app);

    const { status, body } = await invokeApp(app, "GET", "/non-existent-route");
    expect(status).toBe(404);
    expect(body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "The requested endpoint does not exist.",
      },
    });
  });

  it("GET / returns 200 with service description", async () => {
    const app = createHealthApp(new InMemoryDataStore());

    const { status, body } = await invokeApp(app, "GET", "/");
    expect(status).toBe(200);
    expect(body).toContain("FRIDAY AI Assistant is running");
  });

  it("handles malformed JSON body with 400 and structured error body", () => {
    const app = createHealthApp(new InMemoryDataStore());
    const err = new SyntaxError("Unexpected token in JSON at position 0");
    (err as any).status = 400;

    let resStatus = 0;
    let resBody: any = null;
    const res = {
      status(code: number) {
        resStatus = code;
        return this;
      },
      json(data: any) {
        resBody = data;
        return this;
      },
    };

    const errorMiddleware = (app as any)._router.stack.find(
      (layer: any) => layer.handle?.length === 4
    )?.handle;
    expect(errorMiddleware).toBeDefined();

    errorMiddleware(err, {}, res, () => {});

    expect(resStatus).toBe(400);
    expect(resBody).toEqual({
      error: {
        code: "MALFORMED_JSON",
        message: "Request body contains invalid JSON.",
      },
    });
  });

  it("startHealthServer returns both app and closable http.Server handle", async () => {
    const handle = startHealthServer({ store: new InMemoryDataStore(), port: 0 });
    expect(handle.app).toBeDefined();
    expect(handle.server).toBeDefined();
    await new Promise<void>((resolve, reject) => {
      handle.server.close((err) => (err ? reject(err) : resolve()));
    });
  });
});
