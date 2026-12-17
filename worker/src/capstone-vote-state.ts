import type { Env } from './types';
import { jsonResponse } from './http';

const VOTE_TTL_MS = 60 * 60 * 24 * 90 * 1000;
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

type VoteAction = 'add' | 'remove';

interface VoteRequest {
  slug?: string;
  voterHash?: string;
  ipHash?: string;
  action?: string;
}

interface VoterRecord {
  source: 'current' | 'legacy';
  voted: boolean;
  expiresAt: number;
}

interface RateRecord {
  count: number;
  expiresAt: number;
}

interface AppliedVote {
  rateLimited: false;
  votes: number;
  voted: boolean;
  changed: boolean;
}

interface RateLimitedVote {
  rateLimited: true;
}

type VoteResult = AppliedVote | RateLimitedVote;

function isSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isVoterRecord(value: unknown): value is VoterRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<VoterRecord>;
  return (
    (record.source === 'current' || record.source === 'legacy') &&
    typeof record.voted === 'boolean' &&
    typeof record.expiresAt === 'number' &&
    Number.isFinite(record.expiresAt)
  );
}

function isRateRecord(value: unknown): value is RateRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<RateRecord>;
  return (
    typeof record.count === 'number' &&
    Number.isSafeInteger(record.count) &&
    record.count >= 0 &&
    typeof record.expiresAt === 'number' &&
    Number.isFinite(record.expiresAt)
  );
}

function parseCount(value: unknown): number {
  const count =
    typeof value === 'number' ? value : Number.parseInt(String(value || '0'), 10);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function countStorageKey(slug: string): string {
  return `count:${slug}`;
}

function voterStorageKey(slug: string, voterHash: string): string {
  return `voter:${slug}:${voterHash}`;
}

function rateStorageKey(ipHash: string): string {
  return `rate:${ipHash}`;
}

/**
 * Serialized owner for all live capstone vote state.
 *
 * One object is used for the whole showcase event so voter uniqueness, every
 * project aggregate, and the per-IP rate counter can change in one transaction.
 */
export class CapstoneVoteState {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private tail: Promise<void> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  /**
   * Durable Object storage transactions are atomic, while this queue also keeps
   * legacy KV discovery and first-count migration from interleaving with a vote.
   */
  fetch(request: Request): Promise<Response> {
    const response = this.tail.then(
      () => this.handleRequest(request),
      () => this.handleRequest(request)
    );
    this.tail = response.then(
      () => undefined,
      () => undefined
    );
    return response;
  }

  private async handleRequest(request: Request): Promise<Response> {
    try {
      const pathname = new URL(request.url).pathname;

      if (pathname === '/counts' && request.method === 'POST') {
        return this.handleCounts(request);
      }
      if (pathname === '/vote' && request.method === 'POST') {
        return this.handleVote(request);
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch (error) {
      console.error('CapstoneVoteState error:', error);
      return jsonResponse({ error: 'Internal vote state error' }, 500);
    }
  }

  private async handleCounts(request: Request): Promise<Response> {
    const body = (await request.json()) as { slugs?: unknown };
    if (
      !Array.isArray(body.slugs) ||
      body.slugs.length > 100 ||
      !body.slugs.every(isSlug)
    ) {
      return jsonResponse({ error: 'Invalid slugs' }, 400);
    }

    const counts: Record<string, number> = {};
    for (const slug of new Set(body.slugs)) {
      counts[slug] = await this.ensureCount(slug);
    }

    return jsonResponse({ counts });
  }

  private async handleVote(request: Request): Promise<Response> {
    const body = (await request.json()) as VoteRequest;
    if (
      !isSlug(body.slug) ||
      !isHash(body.voterHash) ||
      !isHash(body.ipHash) ||
      (body.action !== 'add' && body.action !== 'remove')
    ) {
      return jsonResponse({ error: 'Invalid vote state request' }, 400);
    }

    const result = await this.applyVote(
      body.slug,
      body.voterHash,
      body.ipHash,
      body.action
    );

    if (result.rateLimited) {
      return jsonResponse(
        { error: 'Too many votes from your IP, please try again later.' },
        429
      );
    }

    return jsonResponse({
      slug: body.slug,
      votes: result.votes,
      voted: result.voted,
      changed: result.changed,
    });
  }

  private async ensureCount(slug: string): Promise<number> {
    const key = countStorageKey(slug);
    const stored = await this.state.storage.get<unknown>(key);
    if (stored !== undefined) return parseCount(stored);

    // Preserve the displayed tally when the Durable Object is first deployed.
    // From this point onward the object, rather than KV, owns every mutation.
    const legacy = await this.env.CAPSTONE_VOTES.get(`cap:count:${slug}`);
    const count = parseCount(legacy);
    await this.state.storage.put(key, count);
    return count;
  }

  private async readLegacyVoter(
    slug: string,
    voterHash: string,
    now: number
  ): Promise<VoterRecord | null> {
    const keyName = `cap:voted:${voterHash}:${slug}`;
    const listed = await this.env.CAPSTONE_VOTES.list({
      prefix: keyName,
      limit: 1,
    });
    const key = listed.keys.find((candidate) => candidate.name === keyName);
    if (!key) return null;

    const expiresAt = key.expiration
      ? key.expiration * 1000
      : now + VOTE_TTL_MS;
    if (expiresAt <= now) return null;

    return { source: 'legacy', voted: true, expiresAt };
  }

  private async applyVote(
    slug: string,
    voterHash: string,
    ipHash: string,
    action: VoteAction
  ): Promise<VoteResult> {
    await this.ensureCount(slug);

    const now = Date.now();
    const voterKey = voterStorageKey(slug, voterHash);
    const existing = await this.state.storage.get<unknown>(voterKey);
    const legacyVoter =
      existing === undefined
        ? await this.readLegacyVoter(slug, voterHash, now)
        : null;

    return this.state.storage.transaction(async (transaction) => {
      const rateKey = rateStorageKey(ipHash);
      const storedRate = await transaction.get<unknown>(rateKey);
      const rate =
        isRateRecord(storedRate) && storedRate.expiresAt > now
          ? storedRate
          : { count: 0, expiresAt: now + RATE_LIMIT_WINDOW_MS };

      if (rate.count >= RATE_LIMIT_MAX) {
        return { rateLimited: true };
      }

      const countKey = countStorageKey(slug);
      let count = parseCount(await transaction.get<unknown>(countKey));
      const storedVoter = await transaction.get<unknown>(voterKey);
      let voter = isVoterRecord(storedVoter) ? storedVoter : null;
      if (voter && voter.expiresAt <= now) voter = null;
      if (!voter && legacyVoter) voter = legacyVoter;

      const alreadyVoted = voter?.voted === true;
      let changed = false;

      if (action === 'add' && !alreadyVoted) {
        changed = true;
        if (voter?.source === 'legacy') {
          voter = { ...voter, voted: true };
        } else {
          count += 1;
          voter = {
            source: 'current',
            voted: true,
            expiresAt: now + VOTE_TTL_MS,
          };
        }
      } else if (action === 'remove' && alreadyVoted) {
        changed = true;
        if (voter?.source === 'legacy') {
          // Legacy marker and count writes were independent, so a marker cannot
          // safely prove it contributed to the imported aggregate. Keep it as
          // an idempotency record, but never let it debit the migration baseline.
          voter = { ...voter, voted: false };
        } else {
          count = Math.max(0, count - 1);
          voter = null;
        }
      }

      if (voter) await transaction.put(voterKey, voter);
      else await transaction.delete(voterKey);

      if (changed) {
        await transaction.put(countKey, count);
        await transaction.put(rateKey, {
          count: rate.count + 1,
          expiresAt: now + RATE_LIMIT_WINDOW_MS,
        } satisfies RateRecord);
      }

      return {
        rateLimited: false,
        votes: count,
        voted: action === 'add',
        changed,
      };
    });
  }
}
