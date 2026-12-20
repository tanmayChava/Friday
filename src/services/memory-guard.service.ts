import type { DataStore } from "../db/datastore.js";
import type { Memory } from "../db/schema.js";
import { rememberAction } from "../actions/actions.js";

export interface PendingMemory {
  id: string;
  userId: number;
  chatId: number;
  content: string;
  tags: string[];
  importance: number;
  source: "web";
  createdAt: string;
}

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_PENDING_MEMORIES = 200;

const _pendingMemories = new Map<string, PendingMemory>();
const _inFlightConfirmations = new Set<string>();

function pruneExpiredMemories(): void {
  const now = Date.now();
  for (const [id, pending] of _pendingMemories.entries()) {
    const age = now - new Date(pending.createdAt).getTime();
    if (age > PENDING_TTL_MS) {
      _pendingMemories.delete(id);
    }
  }
}

export function registerPendingMemory(pending: PendingMemory): void {
  pruneExpiredMemories();
  _pendingMemories.set(pending.id, pending);
  while (_pendingMemories.size > MAX_PENDING_MEMORIES) {
    const oldestKey = _pendingMemories.keys().next().value;
    if (oldestKey === undefined) break;
    _pendingMemories.delete(oldestKey);
  }
}

export function getPendingMemory(id: string): PendingMemory | undefined {
  const pending = _pendingMemories.get(id);
  if (!pending) return undefined;

  const age = Date.now() - new Date(pending.createdAt).getTime();
  if (age > PENDING_TTL_MS) {
    _pendingMemories.delete(id);
    return undefined;
  }

  return pending;
}

export function clearPendingMemories(): void {
  _pendingMemories.clear();
  _inFlightConfirmations.clear();
}

export async function confirmPendingMemory(
  id: string,
  store: DataStore
): Promise<Memory | null> {
  if (_inFlightConfirmations.has(id)) return null;
  const pending = getPendingMemory(id);
  if (!pending) return null;

  _inFlightConfirmations.add(id);
  try {
    const saved = await rememberAction(
      pending.content,
      pending.tags,
      pending.importance,
      store,
      pending.userId,
      "web"
    );
    _pendingMemories.delete(id);
    return saved;
  } finally {
    _inFlightConfirmations.delete(id);
  }
}

export function rejectPendingMemory(id: string): boolean {
  return _pendingMemories.delete(id);
}
