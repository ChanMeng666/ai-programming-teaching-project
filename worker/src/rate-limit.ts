interface RateLimitRecord {
  count: number;
  resetAt: number;
}

interface RateLimitDecision {
  allowed: boolean;
}

interface RateLimitRequest {
  limit?: unknown;
  windowSeconds?: unknown;
}

const STATE_KEY = 'counter';

/**
 * Serializes rate-limit reservations for one logical key. Each source and
 * operation maps to its own Durable Object instance through `idFromName`.
 */
export class RateLimiter {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/reserve') {
      return jsonResponse({ error: 'Not found' }, 404);
    }

    const body = (await request.json()) as RateLimitRequest;
    const { limit, windowSeconds } = body;
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      typeof windowSeconds !== 'number' ||
      !Number.isSafeInteger(windowSeconds) ||
      windowSeconds <= 0 ||
      windowSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
    ) {
      return jsonResponse({ error: 'Invalid rate limit configuration' }, 400);
    }

    const now = Date.now();
    const windowMilliseconds = windowSeconds * 1000;
    const decision = await this.state.storage.transaction(async (transaction) => {
      const current = await transaction.get<unknown>(STATE_KEY);
      if (current !== undefined && !isRateLimitRecord(current)) {
        throw new Error('Invalid rate limiter state');
      }

      if (!current || current.resetAt <= now) {
        await transaction.put<RateLimitRecord>(STATE_KEY, {
          count: 1,
          resetAt: now + windowMilliseconds,
        });
        return { allowed: true };
      }

      if (current.count >= limit) {
        return { allowed: false };
      }

      await transaction.put<RateLimitRecord>(STATE_KEY, {
        count: current.count + 1,
        // Match the previous cache TTL semantics: accepted work extends the
        // window, while rejected work does not keep a source blocked forever.
        resetAt: now + windowMilliseconds,
      });
      return { allowed: true };
    });

    return jsonResponse(decision);
  }
}

function isRateLimitRecord(value: unknown): value is RateLimitRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Partial<RateLimitRecord>;
  return (
    Number.isSafeInteger(record.count) &&
    (record.count ?? 0) > 0 &&
    Number.isSafeInteger(record.resetAt) &&
    (record.resetAt ?? 0) > 0
  );
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

/** Reserve one unit before protected work. Limiter failures fail closed. */
export async function reserveRateLimit(
  namespace: DurableObjectNamespace,
  key: string,
  limit: number,
  windowSeconds: number
): Promise<boolean> {
  const id = namespace.idFromName(key);
  const response = await namespace.get(id).fetch('https://rate-limiter.internal/reserve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit, windowSeconds }),
  });

  if (!response.ok) {
    throw new Error(`Rate limiter reservation failed with status ${response.status}`);
  }

  const decision = (await response.json()) as RateLimitDecision;
  if (typeof decision.allowed !== 'boolean') {
    throw new Error('Rate limiter returned an invalid decision');
  }
  return decision.allowed;
}
