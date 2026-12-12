/**
 * Conversation session management.
 *
 * Stores per-user conversation history in Redis with a TTL.
 * Falls back to an in-memory map if Redis is unavailable (dev/test only).
 */

import { createClient } from 'redis';
import type { ConversationMessage } from './claude.js';

const SESSION_TTL_SECONDS = 60 * 60 * 4; // 4 hours of inactivity clears history
const MAX_HISTORY_MESSAGES = 20;          // cap to avoid token bloat

let redisClient: ReturnType<typeof createClient> | null = null;
const memoryFallback = new Map<string, ConversationMessage[]>();

// Track whether we've given up on Redis so we don't keep retrying every call.
let redisDisabled = false;

export async function getRedisClient(): Promise<ReturnType<typeof createClient>> {
  if (redisDisabled) {
    throw new Error('redis disabled (prior connect failed) — using memory fallback');
  }
  if (!redisClient) {
    redisClient = createClient({
      url: process.env.REDIS_URL,
      socket: {
        connectTimeout: 1000,           // fail fast (default is no timeout)
        reconnectStrategy: false,       // don't auto-retry on disconnect
      },
    });
    // Suppress error events once disabled — node-redis emits one on each reconnect attempt.
    redisClient.on('error', (err: Error) => {
      if (!redisDisabled) console.error('[redis] Client error:', err.message);
    });
    try {
      await redisClient.connect();
    } catch (e) {
      console.warn('[redis] connect failed, switching to in-memory fallback:', (e as Error).message);
      redisDisabled = true;
      try { await redisClient.disconnect(); } catch { /* ignore */ }
      redisClient = null;
      throw e;
    }
  }
  return redisClient;
}

function sessionKey(key: string): string {
  return `session:${key}`;
}

export async function getHistory(key: string): Promise<ConversationMessage[]> {
  try {
    const redis = await getRedisClient();
    const raw = await redis.get(sessionKey(key));
    return raw ? (JSON.parse(raw) as ConversationMessage[]) : [];
  } catch {
    return memoryFallback.get(key) ?? [];
  }
}

export async function appendHistory(
  key: string,
  messages: ConversationMessage[],
): Promise<void> {
  const current = await getHistory(key);
  const updated = [...current, ...messages].slice(-MAX_HISTORY_MESSAGES);

  try {
    const redis = await getRedisClient();
    await redis.set(sessionKey(key), JSON.stringify(updated), {
      EX: SESSION_TTL_SECONDS,
    });
  } catch {
    memoryFallback.set(key, updated);
  }
}

export async function clearHistory(key: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.del(sessionKey(key));
  } catch {
    memoryFallback.delete(key);
  }
}

// ─── Pending escalation flag ──────────────────────────────────────────────────

const pendingFallback = new Set<string>();

function pendingKey(phoneNumber: string): string {
  return `pending_escalation:${phoneNumber}`;
}

export async function setPendingEscalation(phoneNumber: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(pendingKey(phoneNumber), '1', { EX: SESSION_TTL_SECONDS });
  } catch {
    pendingFallback.add(phoneNumber);
  }
}

export async function getPendingEscalation(phoneNumber: string): Promise<boolean> {
  try {
    const redis = await getRedisClient();
    return (await redis.get(pendingKey(phoneNumber))) === '1';
  } catch {
    return pendingFallback.has(phoneNumber);
  }
}

export async function clearPendingEscalation(phoneNumber: string): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.del(pendingKey(phoneNumber));
  } catch {
    pendingFallback.delete(phoneNumber);
  }
}

// ─── Active conversation listing ─────────────────────────────────────────────

export async function listActiveConversations(): Promise<Array<{
  phoneNumber: string;
  messageCount: number;
  lastActivityAt: number;
}>> {
  try {
    const redis = await getRedisClient();
    const keys: string[] = [];
    for await (const key of redis.scanIterator({ MATCH: 'session:*', COUNT: 100 })) {
      keys.push(key as string);
    }
    if (keys.length === 0) return [];
    const values = await redis.mGet(keys);
    return keys.map((k, i) => {
      const sessionPart = k.replace(/^session:/, '');
      const phoneNumber = sessionPart.split(':')[0] ?? sessionPart;
      let messages: ConversationMessage[] = [];
      try {
        messages = JSON.parse(values[i] ?? '[]');
      } catch {
        messages = [];
      }
      const timestamps = messages
        .map(m => Number((m as { timestamp?: unknown }).timestamp) || 0)
        .filter(n => n > 0);
      const lastActivityAt = timestamps.length === 0 ? 0 : Math.max(...timestamps);
      return { phoneNumber, messageCount: messages.length, lastActivityAt };
    });
  } catch {
    return [];
  }
}
