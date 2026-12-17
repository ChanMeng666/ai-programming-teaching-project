import { jsonResponse } from './http';

export const HOUR = 60 * 60 * 1000;
export const LIMITS = { chat: 30, submit: 5, list: 60, projects: 60 } as const;
type Operation = keyof typeof LIMITS;

// The array is bounded by the operation's limit. Only a reservation that is
// still inside the last hour consumes capacity. No moving reset deadline.
export function reserve(timestamps: number[], now: number, limit: number): number[] | null {
  const recent = timestamps.filter((t) => t > now - HOUR);
  if (recent.length >= limit) return null;
  return [...recent, now];
}

export class RateLimiter {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname.slice(1) as Operation;
    if (request.method !== 'POST' || !Object.hasOwn(LIMITS, op)) {
      return jsonResponse({ error: 'Unknown operation' }, 400);
    }

    const allowed = await this.state.storage.transaction(async (tx) => {
      const times = (await tx.get<number[]>('times')) ?? [];
      const now = Date.now();
      const next = reserve(times, now, LIMITS[op]);
      if (!next) return false;
      await tx.put('times', next);
      await tx.setAlarm(now + HOUR);
      return true;
    });
    return new Response(null, { status: allowed ? 204 : 429 });
  }

  async alarm(): Promise<void> {
    // A delayed alarm must never reset a more recent reservation.
    await this.state.storage.transaction(async (tx) => {
      const times = await tx.get<number[]>('times');
      if (!times?.length) return;
      const expires = times[times.length - 1] + HOUR;
      if (expires <= Date.now()) await tx.delete('times');
      else await tx.setAlarm(expires);
    });
  }
}

export async function reserveRateLimit(
  namespace: DurableObjectNamespace,
  operation: Operation,
  ip: string
): Promise<boolean> {
  const id = namespace.idFromName(operation + ':' + ip);
  const response = await namespace.get(id).fetch('https://limiter/' + operation, { method: 'POST' });
  if (response.status === 429) return false;
  if (response.status !== 204) throw new Error('Rate limiter unavailable');
  return true;
}
