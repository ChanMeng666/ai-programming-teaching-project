import { cacheGetJson, cacheJson } from './cache';
import { reserveRateLimit } from './rate-limit';
import type { Env } from './types';

type Result<T> = { status: 200; data: T } | { status: 502 };
type Outcome<T> = Result<T> | { status: 429 };

// Share only parsed data, never a Response stream or a caller's quota decision.
// This optimization is isolate-local. The admission limit is global per source.
export function cachedNotionList<T>(operation: 'list' | 'projects', ttl: number) {
  const pending = new Map<string, { ip: string; work: Promise<Outcome<T>> }>();

  return async function read(
    env: Env,
    ip: string,
    key: Request,
    load: () => Promise<T>
  ): Promise<Outcome<T>> {
    const cached = await cacheGetJson<Result<T>>(key);
    if (cached) return cached;

    // Join before admission so that a burst for one page costs one reservation.
    // A rejected leader can never consume or deny another visitor's quota.
    while (pending.has(key.url)) {
      const existing = pending.get(key.url)!;
      const result = await existing.work;
      if (result.status !== 429 || existing.ip === ip) return result;
    }

    const work = (async (): Promise<Outcome<T>> => {
      const filled = await cacheGetJson<Result<T>>(key);
      if (filled) return filled;
      if (!(await reserveRateLimit(env.RATE_LIMITER, operation, ip))) {
        return { status: 429 };
      }
      let result: Result<T>;
      try {
        result = { status: 200, data: await load() };
      } catch {
        // Cache provider errors briefly. Never cache 429 or expose upstream data.
        result = { status: 502 };
      }
      await cacheJson(key, result, result.status === 200 ? ttl : 30, null);
      return result;
    })();
    pending.set(key.url, { ip, work });
    try {
      return await work;
    } finally {
      pending.delete(key.url);
    }
  };
}
