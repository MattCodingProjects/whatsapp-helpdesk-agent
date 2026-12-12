import { describe, it, expect, beforeEach, vi } from 'vitest';

const redisMock = {
  incr: vi.fn(),
  expire: vi.fn(),
  get: vi.fn(),
};

vi.mock('../src/sessions.js', () => ({
  getRedisClient: vi.fn(async () => redisMock),
}));

import { incr, read } from '../src/counters.js';

describe('counters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisMock.incr.mockResolvedValue(1);
    redisMock.expire.mockResolvedValue(1);
    redisMock.get.mockResolvedValue(null);
  });

  it('incr writes to volume:{bucket}:{YYYY-MM-DD} with 36h TTL', async () => {
    await incr('inbound');
    expect(redisMock.incr).toHaveBeenCalledTimes(1);
    const key = redisMock.incr.mock.calls[0][0] as string;
    expect(key).toMatch(/^volume:inbound:\d{4}-\d{2}-\d{2}$/);
    expect(redisMock.expire).toHaveBeenCalledWith(key, 36 * 60 * 60);
  });

  it('read returns today + (today+yesterday) sum', async () => {
    redisMock.get
      .mockResolvedValueOnce('5')
      .mockResolvedValueOnce('3');
    const result = await read('inbound');
    expect(result).toEqual({ today: 5, last24h: 8 });
  });

  it('read coerces missing keys to 0', async () => {
    redisMock.get.mockResolvedValue(null);
    const result = await read('outbound');
    expect(result).toEqual({ today: 0, last24h: 0 });
  });

  it('read handles malformed values as 0', async () => {
    redisMock.get.mockResolvedValueOnce('garbage');
    redisMock.get.mockResolvedValueOnce(null);
    const result = await read('escalated');
    expect(result.today).toBe(0);
    expect(result.last24h).toBe(0);
  });
});
