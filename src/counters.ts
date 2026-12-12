import { getRedisClient } from './sessions.js';

export type Bucket = 'inbound' | 'outbound' | 'escalated';

function todayKey(bucket: Bucket): string {
  const day = new Date().toISOString().slice(0, 10);
  return `volume:${bucket}:${day}`;
}

function yesterdayKey(bucket: Bucket): string {
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  return `volume:${bucket}:${day}`;
}

export async function incr(bucket: Bucket): Promise<void> {
  try {
    const redis = await getRedisClient();
    const key = todayKey(bucket);
    await redis.incr(key);
    await redis.expire(key, 36 * 60 * 60);
  } catch {
    // Redis down — silently skip. Counters are best-effort.
  }
}

export async function read(bucket: Bucket): Promise<{ today: number; last24h: number }> {
  try {
    const redis = await getRedisClient();
    const [t, y] = await Promise.all([
      redis.get(todayKey(bucket)),
      redis.get(yesterdayKey(bucket)),
    ]);
    const tNum = Number(t) || 0;
    const yNum = Number(y) || 0;
    return { today: tNum, last24h: tNum + yNum };
  } catch {
    return { today: 0, last24h: 0 };
  }
}
