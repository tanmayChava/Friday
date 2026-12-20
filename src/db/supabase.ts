import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "../config/env.js";
import type { Database } from "./schema.js";

const SUPABASE_FETCH_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUS_CODES = new Set([502, 503, 504]);

let _client: SupabaseClient<Database> | null = null;

async function fetchWithTimeoutAndRetry(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const maxAttempts = isIdempotent ? 2 : 1;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`Supabase request timed out after ${SUPABASE_FETCH_TIMEOUT_MS / 1000}s`));
    }, SUPABASE_FETCH_TIMEOUT_MS);

    const parentSignal = init?.signal;
    const onParentAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timeoutId);
        throw parentSignal.reason ?? new Error("Request aborted");
      }
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      const response = await fetch(input, { ...init, signal: controller.signal });
      if (isIdempotent && attempt < maxAttempts && TRANSIENT_STATUS_CODES.has(response.status)) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      return response;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && !parentSignal?.aborted) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  throw lastErr;
}

export function getSupabaseClient(): SupabaseClient<Database> {
  if (!_client) {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = env();
    _client = createClient<Database>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
      global: { fetch: fetchWithTimeoutAndRetry },
    });
  }
  return _client;
}
