import type { Env } from './types';
import { notionFetch, type NotionRichText, richText, readRichText, readTitle } from './notion';
import { jsonResponse, clientIp } from './http';
import { cacheKey, cachePut } from './cache';
import { isSlug } from './capstone-vote-state';
import { cachedNotionList } from './notion-cache';

const LIST_CACHE_TTL = 60; // 1 minute — newly published rows surface within ~60s
const RESPONSE_CACHE_TTL = 20; // full /api/capstones payload, incl. vote counts
const COHORT = 'TECHNEST 2026';

const TRACKS = ['Campus Life', 'Personal Growth', 'Creative Tools'] as const;
type Track = (typeof TRACKS)[number];

/** See src/cache.ts for why these live in the edge cache rather than KV. */
function cacheKeys(request: Request): { list: Request; response: Request } {
  return {
    list: cacheKey(request, 'capstones/v2/notion-list'),
    response: cacheKey(request, 'capstones/v2/list-response'),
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

function voteState(env: Env): DurableObjectStub {
  const id = env.CAPSTONE_VOTE_STATE.idFromName(COHORT);
  return env.CAPSTONE_VOTE_STATE.get(id);
}

async function getVoteCounts(
  env: Env,
  slugs: string[]
): Promise<Record<string, number>> {
  const response = await voteState(env).fetch(
    'https://capstone-vote-state.internal/counts',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slugs }),
    }
  );
  if (!response.ok) {
    throw new Error(`Vote state count read failed: ${response.status}`);
  }
  const body = (await response.json()) as {
    counts?: Record<string, number>;
  };
  if (!body.counts || slugs.some((s) => !Number.isSafeInteger(body.counts?.[s]))) {
    throw new Error('Incomplete vote totals');
  }
  return body.counts;
}

// Both the list and vote routes validate against this shared, bounded query.
const readProjects = cachedNotionList<CapstoneProject[]>('projects', LIST_CACHE_TTL);

async function getPublishedProjects(request: Request, env: Env, ip: string) {
  return readProjects(env, ip, cacheKeys(request).list, async () => {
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

    if (!res.ok) throw new Error('Notion capstones query failed');

    const data = (await res.json()) as { results: NotionCapstonePage[] };
    return data.results
      .map(mapPageToProject)
      .filter((p) => isSlug(p.slug) && p.title);
  });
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

    const ip = clientIp(request);
    if (!ip) return jsonResponse({ error: 'Unable to verify request source.' }, 403);
    const list = await getPublishedProjects(request, env, ip);
    if (list.status !== 200) return jsonResponse({ error: 'Failed to fetch capstones' }, list.status);
    const projects = list.data;

    // Vote counts are read from their serialized owner. The response cache
    // above keeps routine polls from invoking the Durable Object.
    const counts = await getVoteCounts(
      env,
      projects.map((project) => project.slug)
    );
    const withVotes = projects.map((project) => ({
      ...project,
      votes: counts[project.slug],
    }));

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

// Old clients can still send clientId. Neither it nor the user agent establishes
// identity. One anonymous reaction per Cloudflare source and project.
export async function handleVote(
  request: Request,
  env: Env,
  ctx: ExecutionContext | null = null
): Promise<Response> {
  try {
    const body = await request.json<{ slug?: string; action?: string }>();
    const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
    const action = body?.action ?? 'add';
    if (!isSlug(slug)) return jsonResponse({ error: 'Invalid slug' }, 400);
    if (action !== 'add' && action !== 'remove') return jsonResponse({ error: 'Invalid action' }, 400);
    const ip = clientIp(request);
    if (!ip) return jsonResponse({ error: 'Unable to verify request source.' }, 403);
    if (!env.NOTION_CAPSTONE_DATABASE_ID) {
      return jsonResponse({ error: 'Capstone showcase is not configured.' }, 503);
    }

    const list = await getPublishedProjects(request, env, ip);
    if (list.status !== 200) {
      return jsonResponse({ error: 'Unable to validate project right now.' }, list.status === 429 ? 429 : 503);
    }
    if (!list.data.some((p) => p.slug === slug)) {
      return jsonResponse({ error: 'Unknown project' }, 404);
    }

    // A deterministic namespace-scoped identifier, without storing raw addresses.
    const source = env.CAPSTONE_VOTE_STATE.idFromName('source:' + ip).toString();
    const stateResponse = await voteState(env).fetch(
      'https://capstone-vote-state.internal/vote',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug,
          source,
          action,
        }),
      }
    );
    if (stateResponse.status === 429) {
      return jsonResponse(
        { error: 'Too many votes from your IP, please try again later.' },
        429
      );
    }
    if (!stateResponse.ok) {
      throw new Error(`Vote state update failed: ${stateResponse.status}`);
    }
    const result = (await stateResponse.json()) as {
      votes: number;
      voted: boolean;
      changed: boolean;
    };

    if (result.changed) {
      // Drop the cached list response so the new tally surfaces immediately in
      // this colo instead of after RESPONSE_CACHE_TTL.
      const bust = caches.default.delete(cacheKeys(request).response);
      if (ctx) ctx.waitUntil(bust);
      else await bust;
    }

    return jsonResponse({
      slug,
      votes: result.votes,
      voted: result.voted,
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
