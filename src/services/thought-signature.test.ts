import { describe, it, expect, vi } from "vitest";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { generateText, tool } from "ai";
import { z } from "zod";

describe("Google Generative AI Thought Signature Preservation", () => {
  it("preserves model thoughtSignature across multi-step tool calls", async () => {
    let capturedStep2Parts: any[] | null = null;
    const testSignature = "SIGNATURE_TEST_CRYPTO_TOKEN_9999";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: any, options: any) => {
      const body = JSON.parse(options.body);
      const hasToolResponse = body.contents.some((c: any) =>
        c.parts?.some((p: any) => "functionResponse" in p)
      );

      if (!hasToolResponse) {
        // Step 1: Return a tool call with an encrypted thoughtSignature from Gemini
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "web_search",
                        args: { query: "AI news" },
                      },
                      thoughtSignature: testSignature,
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        // Step 2: Capture what was echoed back to Gemini
        capturedStep2Parts = body.contents[1].parts;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Search finished." }],
                },
                finishReason: "STOP",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }) as any;

    try {
      const google = createGoogleGenerativeAI({ apiKey: "mock-api-key" });
      const result = await generateText({
        model: google("gemini-3.5-flash-lite"),
        prompt: "Check latest news",
        tools: {
          web_search: tool({
            description: "Search web",
            parameters: z.object({ query: z.string() }),
            execute: async () => ({ results: ["news result 1"] }),
          }),
        },
        maxSteps: 2,
      });

      expect(result.text).toBe("Search finished.");
      expect(capturedStep2Parts).not.toBeNull();
      expect(capturedStep2Parts![0].functionCall.name).toBe("web_search");
      // Must preserve the exact cryptographic token, not skip or strip it
      expect(capturedStep2Parts![0].thoughtSignature).toBe(testSignature);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("patches both CJS and ESM @ai-sdk/google bundles with thoughtSignature in contentSchema", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const cjsPaths = [
      "node_modules/@ai-sdk/google/dist/index.js",
      "node_modules/@ai-sdk/google/internal/dist/index.js",
    ];
    for (const rel of cjsPaths) {
      const full = path.resolve(process.cwd(), rel);
      const content = fs.readFileSync(full, "utf8");
      expect(content).toMatch(/functionCall:[\s\S]{0,120}thoughtSignature:/);
    }
  });

  it("patches fresh unpatched @ai-sdk/google concise-arrow getToolCallsFromParts bundles idempotently", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");

    const scriptPath = path.resolve(process.cwd(), "scripts/patch-ai-sdk.cjs");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "friday-patch-test-"));

    const buildFixture = (zVar: string, genIdParam: string, genIdCall: string) => `
const contentSchema = ${zVar}.object({
  parts: ${zVar}.array(${zVar}.object({
    functionCall: ${zVar}.object({
      name: ${zVar}.string(),
      args: ${zVar}.unknown()
    })
  }))
});
function getToolCallsFromParts({
  parts,
  ${genIdParam}
}) {
  const functionCallParts = parts == null ? void 0 : parts.filter(
    (part) => "functionCall" in part
  );
  return functionCallParts == null || functionCallParts.length === 0 ? void 0 : functionCallParts.map((part) => ({
    toolCallType: "function",
    toolCallId: ${genIdCall},
    toolName: part.functionCall.name,
    args: JSON.stringify(part.functionCall.args)
  }));
}
switch (part.type) {
  case "tool-call": {
    return {
      functionCall: {
        name: part.toolName,
        args: part.args
      }
    };
  }
}
`;

    const targets = [
      { rel: "node_modules/@ai-sdk/google/dist/index.js", zVar: "import_zod2.z", genIdParam: "generateId: generateId2", genIdCall: "generateId2()" },
      { rel: "node_modules/@ai-sdk/google/dist/index.mjs", zVar: "z2", genIdParam: "generateId: generateId2", genIdCall: "generateId2()" },
      { rel: "node_modules/@ai-sdk/google/internal/dist/index.js", zVar: "import_zod.z", genIdParam: "generateId", genIdCall: "generateId()" },
      { rel: "node_modules/@ai-sdk/google/internal/dist/index.mjs", zVar: "z", genIdParam: "generateId", genIdCall: "generateId()" },
    ];

    try {
      for (const t of targets) {
        const full = path.join(tmpRoot, t.rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, buildFixture(t.zVar, t.genIdParam, t.genIdCall), "utf8");
      }

      const firstRun = execFileSync(process.execPath, [scriptPath], { cwd: tmpRoot, encoding: "utf8" });
      expect(firstRun.trim()).toBe("Patch complete (files=4, schema=4, getter=4, case=4).");

      const firstPassContents = new Map<string, string>();
      for (const t of targets) {
        const full = path.join(tmpRoot, t.rel);
        const patched = fs.readFileSync(full, "utf8");
        firstPassContents.set(t.rel, patched);
        expect(patched).toMatch(/functionCall:[\s\S]{0,120}thoughtSignature:/);
        expect(patched).toContain(`const id = ${t.genIdCall};`);
        expect(patched).toMatch(/__sigMap\.size > \d+/);
        expect(patched).toContain('__cachedEntry && typeof __cachedEntry === "object"');
      }

      const secondRun = execFileSync(process.execPath, [scriptPath], { cwd: tmpRoot, encoding: "utf8" });
      expect(secondRun.trim()).toBe("Patch complete (files=4, schema=4, getter=4, case=4).");
      for (const t of targets) {
        const full = path.join(tmpRoot, t.rel);
        expect(fs.readFileSync(full, "utf8")).toBe(firstPassContents.get(t.rel));
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
