import { describe, it, expect, beforeEach, vi } from 'vitest';

// Force the memory fallback by making redis always throw on connect.
vi.mock('redis', () => ({
  createClient: vi.fn(() => ({
    on: vi.fn(),
    connect: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    get: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    set: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
    del: vi.fn().mockRejectedValue(new Error('Redis unavailable (test)')),
  })),
}));

import { getHistory, appendHistory, clearHistory } from '../src/sessions.js';

beforeEach(() => {
  // Force the memory fallback by pointing at a Redis URL that won't connect
  delete process.env.REDIS_URL;
});

describe('sessions (memory fallback)', () => {
  it('round-trips a single exchange', async () => {
    const key = '+27821234567:t-acme';
    await clearHistory(key);
    await appendHistory(key, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    const h = await getHistory(key);
    expect(h).toHaveLength(2);
    expect(h[0].content).toBe('hi');
    expect(h[1].content).toBe('hello');
  });

  it('isolates by composite key (phone:tenantId)', async () => {
    const a = '+27821234567:t-acme';
    const b = '+27821234567:t-other';
    await clearHistory(a);
    await clearHistory(b);
    await appendHistory(a, [{ role: 'user', content: 'msg-a' }]);
    await appendHistory(b, [{ role: 'user', content: 'msg-b' }]);
    expect((await getHistory(a))[0].content).toBe('msg-a');
    expect((await getHistory(b))[0].content).toBe('msg-b');
  });

  it('clearHistory empties the key', async () => {
    const k = '+27821234567:t-acme';
    await appendHistory(k, [{ role: 'user', content: 'x' }]);
    await clearHistory(k);
    expect(await getHistory(k)).toEqual([]);
  });
});

describe('listActiveConversations', () => {
  it('returns an array (smoke)', async () => {
    const { listActiveConversations } = await import('../src/sessions.js');
    const result = await listActiveConversations();
    expect(Array.isArray(result)).toBe(true);
  });
});
