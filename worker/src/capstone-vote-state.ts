import type { Env } from './types';
import { jsonResponse } from './http';
import { HOUR } from './rate-limit';

const DAY = 24 * HOUR;
const VOTE_TTL = 90 * DAY;
const MAX_CHANGES = 30;

export function isSlug(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

// One SQLite-backed object per cohort. All reads and writes of live counts
// pass through it, including the per-source budget across different projects.
export class CapstoneVoteState {
  private readonly sql: SqlStorage;
  private importing?: Promise<void>;

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS totals (
        slug TEXT PRIMARY KEY, baseline INTEGER NOT NULL CHECK(baseline >= 0),
        added INTEGER NOT NULL DEFAULT 0 CHECK(added >= 0)
      );
      CREATE TABLE IF NOT EXISTS reactions (
        slug TEXT, source TEXT, expires INTEGER NOT NULL, PRIMARY KEY (slug, source)
      );
      CREATE TABLE IF NOT EXISTS changes_log (source TEXT, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS changes_by_source ON changes_log(source, at);
    `);
  }

  // Import each project's lifetime count once, including projects republished
  // later. Old visitor markers cannot establish ownership of a historical vote.
  private async importTotals(slugs: string[]) {
    // Cold reads and likes may arrive together. Wait only for an outstanding
    // import, then recheck which slugs still need a legacy read.
    while (this.importing) await this.importing;
    const missing = slugs.filter((slug) =>
      this.sql.exec('SELECT 1 FROM totals WHERE slug = ?', slug).toArray().length === 0
    );
    if (!missing.length) return;
    this.importing = this.loadLegacy(missing);
    try {
      await this.importing;
    } finally {
      this.importing = undefined;
    }
  }

  private async loadLegacy(missing: string[]) {
    const keys = missing.map((slug) => 'cap:count:' + slug);
    const values = await this.env.CAPSTONE_VOTES.get(keys, 'text');
    this.state.storage.transactionSync(() => {
      missing.forEach((slug, i) => {
        const value = values.get(keys[i]);
        // Only an explicit KV miss means zero. Reject incomplete or corrupt
        // snapshots as a unit so a subsequent request can retry the import.
        if (value === undefined || (value !== null &&
            (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))))) {
          throw new Error('Invalid historical vote total');
        }
        // Never overwrite a row, even when an import is retried.
        this.sql.exec('INSERT OR IGNORE INTO totals(slug, baseline) VALUES (?, ?)', slug, Number(value));
      });
    });
  }

  private total(slug: string): number {
    const { votes } = this.sql.exec<{ votes: number }>(
      'SELECT baseline + added AS votes FROM totals WHERE slug = ?', slug
    ).one();
    if (!Number.isSafeInteger(votes)) throw new Error('Vote count exceeds safe range');
    return votes;
  }

  private apply(slug: string, source: string, voted: boolean) {
    const now = Date.now();
    return this.state.storage.transactionSync(() => {
      const active = this.sql.exec(
        'SELECT 1 FROM reactions WHERE slug = ? AND source = ? AND expires > ?', slug, source, now
      ).toArray().length > 0;
      if (voted === active) return { votes: this.total(slug), voted, changed: false };

      const { used } = this.sql.exec<{ used: number }>(
        'SELECT COUNT(*) AS used FROM changes_log WHERE source = ? AND at > ?', source, now - HOUR
      ).one();
      if (used >= MAX_CHANGES) return null;

      if (voted) {
        this.sql.exec('INSERT OR REPLACE INTO reactions VALUES (?, ?, ?)', slug, source, now + VOTE_TTL);
      } else {
        this.sql.exec('DELETE FROM reactions WHERE slug = ? AND source = ?', slug, source);
      }
      this.sql.exec('UPDATE totals SET added = added + ? WHERE slug = ?', voted ? 1 : -1, slug);
      this.sql.exec('INSERT INTO changes_log VALUES (?, ?)', source, now);
      return { votes: this.total(slug), voted, changed: true };
    });
  }

  // As in the original KV implementation, marker expiry does not erase likes.
  async alarm() {
    const now = Date.now();
    this.sql.exec('DELETE FROM changes_log WHERE at <= ?', now - HOUR);
    this.sql.exec('DELETE FROM reactions WHERE expires <= ?', now);
    if (this.sql.exec('SELECT 1 FROM reactions UNION ALL SELECT 1 FROM changes_log LIMIT 1').toArray().length) {
      await this.state.storage.setAlarm(now + DAY);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { slugs, slug, source, action } = await request.json<{
      slugs?: string[]; slug?: string; source?: string; action?: string;
    }>();
    if (path === '/counts' && Array.isArray(slugs) && slugs.length <= 100 && slugs.every(isSlug)) {
      const unique = [...new Set(slugs)];
      await this.importTotals(unique);
      return jsonResponse({ counts: Object.fromEntries(unique.map((s) => [s, this.total(s)])) });
    }
    if (path !== '/vote' || !isSlug(slug) || typeof source !== 'string' ||
        !/^[a-f0-9]{64}$/.test(source) || (action !== 'add' && action !== 'remove')) {
      return jsonResponse({ error: 'Invalid vote' }, 400);
    }

    await this.importTotals([slug]);
    const result = this.apply(slug, source, action === 'add');
    if (!result) return jsonResponse({ error: 'Too many votes from your IP, please try again later.' }, 429);
    if (result.changed && await this.state.storage.getAlarm() === null) {
      await this.state.storage.setAlarm(Date.now() + DAY);
    }
    return jsonResponse(result);
  }
}
