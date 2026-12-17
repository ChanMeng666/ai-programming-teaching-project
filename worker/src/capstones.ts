import type { Env } from './types';
import { notionFetch, type NotionRichText, richText, readRichText, readTitle } from './notion';
import { jsonResponse } from './http';
import { cacheKey, cachePut, readCounter, writeCounter } from './cache';

const LIST_CACHE_TTL = 60; // 1 minute — newly published rows surface within ~60s
const RESPONSE_CACHE_TTL = 20; // full /api/capstones payload, incl. vote counts
const VOTE_TTL = 60 * 60 * 24 * 90; // 90 days — covers full Demo Day window + buffer
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW = 3600;
const COHORT = 'TECHNEST 2026';

const TRACKS = ['Campus Life', 'Personal Growth', 'Creative Tools'] as const;
type Track = (typeof TRACKS)[number];

/** See src/cache.ts for why these live in the edge cache rather than KV. */
function cacheKeys(request: Request): { list: Request; response: Request } {
  return {
    list: cacheKey(request, 'capstones/notion-list'),
    response: cacheKey(request, 'capstones/list-response'),
  };
}

interface NotionCapstonePage {
  id: string;
  properties: {
    Title: { title: NotionRichText[] };
    Slug: { rich_text: NotionRichText[] };
    Team: { rich_text: NotionRichText[] };
    Track: { select: { name: string } | null };
    Cohort: { select: { name: string } | null };
    Pitch: { rich_text: NotionRichText[] };
    LiveURL: { url: string | null };
    RepoURL: { url: string | null };
    YouTubeURL: { url: string | null };
    HeroImage: { url: string | null };
    Avatar: { url: string | null };
    ProfileURL: { url: string | null };
    PostMortemURL: { url: string | null };
    Status: { select: { name: string } | null };
    SubmittedAt: { date: { start: string } | null };
  };
}

interface CapstoneProject {
  id: string;
  slug: string;
  title: string;
  team: string;
  track: Track | string;
  cohort: string;
  pitch: string;
  liveURL: string;
  repoURL: string;
  youTubeId: string | null;
  /** Raw demo-video URL. Non-YouTube hosts (Loom, Vimeo…) can't be embedded, so the frontend links out instead. */
  demoURL: string;
  heroImage: string;
  avatar: string;
  /** Student's public profile (LinkedIn, GitHub…) — the card links the avatar + team name to it. */
  profileURL: string;
  postMortemURL: string | null;
  submittedAt: string;
}

/**
 * Extract a YouTube video id from common URL shapes:
 *   https://youtu.be/{id}
 *   https://www.youtube.com/watch?v={id}
 *   https://www.youtube.com/embed/{id}
 *   https://www.youtube.com/shorts/{id}
 * Returns null for non-YouTube URLs (e.g. Vimeo) — the frontend then renders
 * a generic "Watch demo" link instead of an embedded player.
 */
function extractYouTubeId(url: string | null | undefined): string | null {
  if (!url) return null;
  const patterns = [
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})/,
    /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/,
    /youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m) return m[1];
  }
  return null;
}

function mapPageToProject(page: NotionCapstonePage): CapstoneProject {
  return {
    id: page.id,
    slug: readRichText(page.properties.Slug).trim(),
    title: readTitle(page.properties.Title),
    team: readRichText(page.properties.Team),
    track: page.properties.Track?.select?.name ?? '',
    cohort: page.properties.Cohort?.select?.name ?? '',
    pitch: readRichText(page.properties.Pitch),
    liveURL: page.properties.LiveURL?.url ?? '',
    repoURL: page.properties.RepoURL?.url ?? '',
    youTubeId: extractYouTubeId(page.properties.YouTubeURL?.url),
    demoURL: page.properties.YouTubeURL?.url ?? '',
    heroImage: page.properties.HeroImage?.url ?? '',
    avatar: page.properties.Avatar?.url ?? '',
    profileURL: page.properties.ProfileURL?.url ?? '',
    postMortemURL: page.properties.PostMortemURL?.url ?? null,
    submittedAt: page.properties.SubmittedAt?.date?.start ?? '',
  };
}

/**
 * SHA-256 hex digest of the input string (uses Web Crypto, available in Workers).
 */
async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function voterHash(ip: string): Promise<string> {
  return sha256Hex(ip);
}

/**
 * Published projects for the current cohort, served from the edge cache when
 * possible and refetched from Notion on a miss. Shared by the list endpoint and
 * the vote endpoint's slug validation, so neither path ever writes to KV.
 * Returns null when Notion is unreachable.
 */
async function getPublishedProjects(
  request: Request,
  env: Env,
  ctx: ExecutionContext | null
): Promise<CapstoneProject[] | null> {
  const listKey = cacheKeys(request).list;

  const cached = await caches.default.match(listKey);
  if (cached) {
    try {
      return (await cached.json()) as CapstoneProject[];
    } catch {
      // Corrupt entry — fall through and refetch.
    }
  }

  const res = await notionFetch(
    env,
    `/databases/${env.NOTION_CAPSTONE_DATABASE_ID}/query`,
    {
      method: 'POST',
      body: JSON.stringify({
        filter: {
          and: [
            { property: 'Status', select: { equals: 'Published' } },
            { property: 'Cohort', select: { equals: COHORT } },
          ],
        },
        sorts: [{ property: 'SubmittedAt', direction: 'ascending' }],
        page_size: 100,
      }),
    }
  );

  if (!res.ok) {
    const err = await res.text();
    console.error('Notion capstones query error:', err);
    return null;
  }

  const data = (await res.json()) as { results: NotionCapstonePage[] };
  const projects = data.results
    .map(mapPageToProject)
    .filter((p) => p.slug && p.title);

  await cachePut(
    listKey,
    jsonResponse(projects, 200, {
      'Cache-Control': `public, max-age=${LIST_CACHE_TTL}`,
    }),
    ctx
  );

  return projects;
}

/**
 * GET /api/capstones
 * Returns published capstone projects with live vote counts.
 *
 * The whole payload — project metadata *and* vote counts — is cached at the
 * edge for RESPONSE_CACHE_TTL seconds, so a poll that hits the cache costs zero
 * KV operations. Counts can therefore lag by up to 20s for passive viewers; a
 * voter never sees stale data because POST /api/capstones/vote returns the
 * authoritative count and busts this entry.
 */
export async function handleListCapstones(
  request: Request,
  env: Env,
  ctx: ExecutionContext | null = null
): Promise<Response> {
  try {
    if (!env.NOTION_CAPSTONE_DATABASE_ID) {
      return jsonResponse(
        { error: 'Capstone database is not configured yet.', projects: [], updatedAt: new Date().toISOString() },
        200
      );
    }

    const responseKey = cacheKeys(request).response;

    const hit = await caches.default.match(responseKey);
    if (hit) return hit;

    const projects = await getPublishedProjects(request, env, ctx);
    if (!projects) {
      return jsonResponse({ error: 'Failed to fetch capstones' }, 502);
    }

    // Vote counts are read live here; the response cache above is what keeps
    // this from running on every poll.
    const withVotes = await Promise.all(
      projects.map(async (p) => ({
        ...p,
        votes: parseInt(
          (await env.CAPSTONE_VOTES.get(`cap:count:${p.slug}`)) || '0',
          10
        ),
      }))
    );

    const response = jsonResponse(
      { projects: withVotes, updatedAt: new Date().toISOString() },
      200,
      { 'Cache-Control': `public, max-age=${RESPONSE_CACHE_TTL}` }
    );

    await cachePut(responseKey, response.clone(), ctx);

    return response;
  } catch (error) {
    console.error('ListCapstones error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/capstones/vote
 * Body: { slug: string, action: 'add' | 'remove' }
 * Toggles one anonymous reaction per Cloudflare-reported source address and
 * project. This is an abuse boundary, not a claim that the count is unique
 * people: shared or changing addresses make anonymous person-level identity
 * impossible. Repeated requests from the same source remain idempotent.
 */
export async function handleVote(
  request: Request,
  env: Env,
  ctx: ExecutionContext | null = null
): Promise<Response> {
  try {
    const body = (await request.json()) as {
      slug?: string;
      action?: string;
    };

    const slug = (body.slug || '').trim();
    const action = body.action === 'remove' ? 'remove' : 'add';

    if (!slug || slug.length > 64 || !/^[A-Za-z0-9_-]+$/.test(slug)) {
      return jsonResponse({ error: 'Invalid slug' }, 400);
    }
    // This Worker is reachable only through its Cloudflare custom domain (see
    // wrangler.toml). Cloudflare supplies this header from the connection and
    // does not let request JSON or User-Agent choose the deduplication identity.
    const ip = request.headers.get('CF-Connecting-IP')?.trim();
    if (!ip) {
      return jsonResponse({ error: 'Unable to verify request source.' }, 403);
    }

    if (!env.NOTION_CAPSTONE_DATABASE_ID) {
      return jsonResponse({ error: 'Capstone showcase is not configured.' }, 503);
    }

    // Validate slug against the current published list. Served from the edge
    // cache, falling back to Notion, so cold-start vote attempts still resolve.
    const list = await getPublishedProjects(request, env, ctx);
    if (!list) {
      return jsonResponse({ error: 'Unable to validate project right now.' }, 503);
    }
    if (!list.some((p) => p.slug === slug)) {
      return jsonResponse({ error: 'Unknown project' }, 404);
    }

    // IP rate limit. Kept in the edge cache, not KV: spending a KV write per
    // reaction attempt is precisely what an abuser would target, and the daily
    // write quota is the scarcest resource this Worker has.
    const rateKey = cacheKey(request, `capstones/rate/${await sha256Hex(ip)}`);
    const rateCount = await readCounter(rateKey);
    if (rateCount >= RATE_LIMIT_MAX) {
      return jsonResponse(
        { error: 'Too many reactions from your IP, please try again later.' },
        429
      );
    }

    const hash = await voterHash(ip);
    const votedKey = `cap:voted:v2:${hash}:${slug}`;
    const countKey = `cap:count:${slug}`;

    const alreadyVoted = !!(await env.CAPSTONE_VOTES.get(votedKey));
    let count = parseInt((await env.CAPSTONE_VOTES.get(countKey)) || '0', 10);

    let changed = false;
    if (action === 'add' && !alreadyVoted) {
      count += 1;
      await env.CAPSTONE_VOTES.put(countKey, String(count));
      await env.CAPSTONE_VOTES.put(votedKey, '1', { expirationTtl: VOTE_TTL });
      changed = true;
    } else if (action === 'remove' && alreadyVoted) {
      count = Math.max(0, count - 1);
      await env.CAPSTONE_VOTES.put(countKey, String(count));
      await env.CAPSTONE_VOTES.delete(votedKey);
      changed = true;
    }

    if (changed) {
      // Only real state changes count against the rate limit — there is nothing
      // to throttle when a replayed request changes nothing.
      await writeCounter(rateKey, rateCount + 1, RATE_LIMIT_WINDOW);

      // Drop the cached list response so the new tally surfaces immediately in
      // this colo instead of after RESPONSE_CACHE_TTL.
      const bust = caches.default.delete(cacheKeys(request).response);
      if (ctx) ctx.waitUntil(bust);
      else await bust;
    }

    return jsonResponse({
      slug,
      votes: count,
      voted: action === 'add' ? true : false,
    });
  } catch (error) {
    console.error('Vote error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/capstones/setup
 * One-time provisioning. Gated by SETUP_SECRET. Creates the capstone Notion DB.
 * Body: { parentPageId: string, setupSecret: string }
 */
export async function handleSetupCapstoneDB(
  request: Request,
  env: Env
): Promise<Response> {
  try {
    const body = (await request.json()) as {
      parentPageId?: string;
      setupSecret?: string;
    };

    if (!env.SETUP_SECRET || body.setupSecret !== env.SETUP_SECRET) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
    if (!body.parentPageId) {
      return jsonResponse({ error: 'parentPageId is required' }, 400);
    }

    const res = await notionFetch(env, '/databases', {
      method: 'POST',
      body: JSON.stringify({
        parent: { type: 'page_id', page_id: body.parentPageId },
        title: richText('TECHNEST 2026 Capstone Showcase'),
        properties: {
          Title: { title: {} },
          Slug: { rich_text: {} },
          Team: { rich_text: {} },
          Track: {
            select: {
              options: TRACKS.map((name) => ({ name })),
            },
          },
          Cohort: {
            select: {
              options: [{ name: COHORT, color: 'blue' }],
            },
          },
          Pitch: { rich_text: {} },
          LiveURL: { url: {} },
          RepoURL: { url: {} },
          YouTubeURL: { url: {} },
          HeroImage: { url: {} },
          PostMortemURL: { url: {} },
          Status: {
            select: {
              options: [
                { name: 'Draft', color: 'gray' },
                { name: 'Published', color: 'green' },
                { name: 'Hidden', color: 'red' },
              ],
            },
          },
          SubmittedAt: { date: {} },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      return jsonResponse({ error: 'Notion API error', details: err }, 502);
    }

    const data = (await res.json()) as { id: string };
    return jsonResponse({
      message: 'Capstone database created successfully',
      databaseId: data.id,
      nextStep:
        "Run: cd worker && npx wrangler secret put NOTION_CAPSTONE_DATABASE_ID — then paste this databaseId.",
    });
  } catch (error) {
    console.error('Capstone setup error:', error);
    return jsonResponse({ error: 'Failed to create database' }, 500);
  }
}

/** Notion `url` properties reject empty strings — use null when blank. */
function urlProp(value: string | null | undefined): { url: string | null } {
  const v = (value || '').trim();
  return { url: v ? v : null };
}

/**
 * POST /api/capstones/admin
 * Publishes a capstone project row in the Notion database, keyed on `slug`:
 * creates it the first time, updates it on every later post.
 * Gated by CAPSTONE_ADMIN_TOKEN. Reusable for every student submission.
 * Body: {
 *   adminToken, title, slug, team, track, pitch,
 *   liveURL?, repoURL?, youTubeURL?, heroImage?, avatar?, profileURL?, postMortemURL?,
 *   cohort?='TECHNEST 2026', status?='Published', submittedAt?=today
 * }
 * Omitted url fields are cleared, so always post the full record.
 */
export async function handleCreateCapstone(
  request: Request,
  env: Env
): Promise<Response> {
  try {
    const body = (await request.json()) as Record<string, string | undefined>;

    if (!env.CAPSTONE_ADMIN_TOKEN || body.adminToken !== env.CAPSTONE_ADMIN_TOKEN) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
    if (!env.NOTION_CAPSTONE_DATABASE_ID) {
      return jsonResponse({ error: 'Capstone database is not configured.' }, 503);
    }

    const title = (body.title || '').trim();
    const slug = (body.slug || '').trim();
    const team = (body.team || '').trim();
    const track = (body.track || '').trim();
    const pitch = (body.pitch || '').trim();

    if (!title) return jsonResponse({ error: 'title is required' }, 400);
    if (!slug || slug.length > 64 || !/^[A-Za-z0-9_-]+$/.test(slug)) {
      return jsonResponse({ error: 'Invalid slug (^[A-Za-z0-9_-]+$, ≤64)' }, 400);
    }
    if (track && !TRACKS.includes(track as Track)) {
      return jsonResponse(
        { error: `Invalid track. Expected one of: ${TRACKS.join(', ')}` },
        400
      );
    }

    const cohort = (body.cohort || COHORT).trim();
    const status = (body.status || 'Published').trim();
    const submittedAt = (body.submittedAt || new Date().toISOString().slice(0, 10)).trim();

    // Ensure the url properties added after the DB was first provisioned exist. Idempotent.
    const patchRes = await notionFetch(
      env,
      `/databases/${env.NOTION_CAPSTONE_DATABASE_ID}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          properties: { Avatar: { url: {} }, ProfileURL: { url: {} } },
        }),
      }
    );
    if (!patchRes.ok) {
      const err = await patchRes.text();
      console.error('Ensure schema error:', err);
      return jsonResponse({ error: 'Failed to ensure schema', details: err }, 502);
    }

    const properties = {
      Title: { title: richText(title) },
      Slug: { rich_text: richText(slug) },
      Team: { rich_text: richText(team) },
      Track: track ? { select: { name: track } } : { select: null },
      Cohort: { select: { name: cohort } },
      Pitch: { rich_text: richText(pitch) },
      LiveURL: urlProp(body.liveURL),
      RepoURL: urlProp(body.repoURL),
      YouTubeURL: urlProp(body.youTubeURL),
      HeroImage: urlProp(body.heroImage),
      Avatar: urlProp(body.avatar),
      ProfileURL: urlProp(body.profileURL),
      PostMortemURL: urlProp(body.postMortemURL),
      Status: { select: { name: status } },
      SubmittedAt: { date: { start: submittedAt } },
    };

    // Upsert on Slug: re-posting a submission edits the existing row rather than
    // creating a duplicate card, so fixing a typo or adding an avatar is one call.
    const findRes = await notionFetch(
      env,
      `/databases/${env.NOTION_CAPSTONE_DATABASE_ID}/query`,
      {
        method: 'POST',
        body: JSON.stringify({
          filter: { property: 'Slug', rich_text: { equals: slug } },
          page_size: 1,
        }),
      }
    );
    if (!findRes.ok) {
      const err = await findRes.text();
      console.error('Lookup capstone error:', err);
      return jsonResponse({ error: 'Notion API error', details: err }, 502);
    }
    const existing = (await findRes.json()) as { results: { id: string }[] };
    const existingId = existing.results[0]?.id ?? null;

    const writeRes = existingId
      ? await notionFetch(env, `/pages/${existingId}`, {
          method: 'PATCH',
          body: JSON.stringify({ properties }),
        })
      : await notionFetch(env, '/pages', {
          method: 'POST',
          body: JSON.stringify({
            parent: { database_id: env.NOTION_CAPSTONE_DATABASE_ID },
            properties,
          }),
        });

    if (!writeRes.ok) {
      const err = await writeRes.text();
      console.error('Write capstone error:', err);
      return jsonResponse({ error: 'Notion API error', details: err }, 502);
    }

    const written = (await writeRes.json()) as { id: string };

    // Bust both cache layers so the change surfaces immediately. Cache API
    // deletes are per-colo, so a colo that never saw this admin call still
    // serves its own copy — bounded by LIST_CACHE_TTL (60s), same as before.
    const keys = cacheKeys(request);
    await Promise.all([
      caches.default.delete(keys.list),
      caches.default.delete(keys.response),
    ]);

    return jsonResponse({
      message: existingId ? 'Capstone project updated' : 'Capstone project created',
      pageId: written.id,
      slug,
      status,
      cohort,
    });
  } catch (error) {
    console.error('Create capstone error:', error);
    return jsonResponse({ error: 'Failed to create capstone' }, 500);
  }
}
