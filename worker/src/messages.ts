import type { Env } from './types';
import { notionFetch, type NotionRichText } from './notion';
import { jsonResponse, clientIp } from './http';
import {
  cacheKey,
  cacheGetJson,
  cacheJson,
  readCounter,
  writeCounter,
} from './cache';

const CACHE_TTL = 300; // 5 minutes
const ERROR_CACHE_TTL = 30;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW = 3600; // 1 hour
const LIST_RATE_LIMIT_MAX = 60;
const LIST_RATE_LIMIT_WINDOW = 3600; // 1 hour
const CURSOR_TOKEN_VERSION = 'v1';
const CURSOR_SIGNING_CONTEXT = 'message-board-cursor';
const MAX_NOTION_CURSOR_BYTES = 512;
const MAX_CURSOR_TOKEN_LENGTH = 768;

const CATEGORIES = ['心得体会', '经验分享', '教程讨论', '其他'] as const;

interface NotionPage {
  id: string;
  properties: {
    Nickname: { title: NotionRichText[] };
    Content: { rich_text: NotionRichText[] };
    Category: { select: { name: string } | null };
    Status: { select: { name: string } | null };
    SubmittedAt: { date: { start: string } | null };
    IP: { rich_text: NotionRichText[] };
  };
}

interface MessageResponse {
  id: string;
  nickname: string;
  content: string;
  category: string;
  submittedAt: string;
}

interface MessageListResponse {
  messages: MessageResponse[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface MessageListError {
  error: string;
}

interface MessageListOutcome {
  body: MessageListResponse | MessageListError;
  status: 200 | 429 | 502;
}

// A Worker isolate can receive concurrent requests before the edge cache is
// populated. Share identical misses so they consume one Notion request.
const inFlightMessageLists = new Map<string, Promise<MessageListOutcome>>();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    return null;
  }

  try {
    const padding = '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(
      value.replace(/-/g, '+').replace(/_/g, '/') + padding
    );
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));

    // Reject alternate encodings so one issued cursor has one cache identity.
    return base64UrlEncode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

async function cursorSigningKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.NOTION_TOKEN),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function cursorSigningInput(encodedCursor: string, env: Env): string {
  return `${CURSOR_SIGNING_CONTEXT}:${env.NOTION_DATABASE_ID}:${CURSOR_TOKEN_VERSION}.${encodedCursor}`;
}

async function issueCursorToken(cursor: string, env: Env): Promise<string> {
  const cursorBytes = new TextEncoder().encode(cursor);
  if (!cursorBytes.length || cursorBytes.length > MAX_NOTION_CURSOR_BYTES) {
    throw new Error('Notion returned an invalid pagination cursor');
  }

  const encodedCursor = base64UrlEncode(cursorBytes);
  const signature = await crypto.subtle.sign(
    'HMAC',
    await cursorSigningKey(env),
    new TextEncoder().encode(cursorSigningInput(encodedCursor, env))
  );
  const token = `${CURSOR_TOKEN_VERSION}.${encodedCursor}.${base64UrlEncode(
    new Uint8Array(signature)
  )}`;

  if (token.length > MAX_CURSOR_TOKEN_LENGTH) {
    throw new Error('Notion returned an oversized pagination cursor');
  }
  return token;
}

async function readCursorToken(token: string, env: Env): Promise<string | null> {
  if (token.length > MAX_CURSOR_TOKEN_LENGTH) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== CURSOR_TOKEN_VERSION) {
    return null;
  }

  const encodedCursor = parts[1];
  const cursorBytes = base64UrlDecode(encodedCursor);
  const signature = base64UrlDecode(parts[2]);
  if (
    !cursorBytes ||
    !signature ||
    !cursorBytes.length ||
    cursorBytes.length > MAX_NOTION_CURSOR_BYTES ||
    signature.length !== 32
  ) {
    return null;
  }

  const verified = await crypto.subtle.verify(
    'HMAC',
    await cursorSigningKey(env),
    signature,
    new TextEncoder().encode(cursorSigningInput(encodedCursor, env))
  );
  if (!verified) {
    return null;
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(cursorBytes);
  } catch {
    return null;
  }
}

/**
 * Map a Notion page to a frontend-safe message object (excludes IP)
 */
function mapPageToMessage(page: NotionPage): MessageResponse {
  return {
    id: page.id,
    nickname:
      page.properties.Nickname?.title?.[0]?.text?.content ?? '匿名',
    content:
      page.properties.Content?.rich_text?.[0]?.text?.content ?? '',
    category: page.properties.Category?.select?.name ?? '其他',
    submittedAt:
      page.properties.SubmittedAt?.date?.start ?? '',
  };
}

/**
 * POST /api/messages/setup
 * One-time endpoint that creates the Notion database under a parent page.
 */
export async function handleSetupDatabase(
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
        title: [{ type: 'text', text: { content: '留言板' } }],
        properties: {
          Nickname: { title: {} },
          Content: { rich_text: {} },
          Category: {
            select: {
              options: CATEGORIES.map((name) => ({ name })),
            },
          },
          Status: {
            select: {
              options: [
                { name: '待审核', color: 'yellow' },
                { name: '已通过', color: 'green' },
                { name: '已拒绝', color: 'red' },
              ],
            },
          },
          SubmittedAt: { date: {} },
          IP: { rich_text: {} },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      return jsonResponse({ error: 'Notion API error', details: err }, 502);
    }

    const data = (await res.json()) as { id: string };
    return jsonResponse({
      message: 'Database created successfully',
      databaseId: data.id,
    });
  } catch (error) {
    console.error('Setup error:', error);
    return jsonResponse({ error: 'Failed to create database' }, 500);
  }
}

/**
 * GET /api/messages
 * Returns approved messages, cached at the edge for CACHE_TTL.
 */
export async function handleGetMessages(
  request: Request,
  env: Env,
  _ctx: ExecutionContext | null = null
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const cursorToken = url.searchParams.get('cursor') || undefined;
    const pageSize = Math.min(
      Math.max(parseInt(url.searchParams.get('pageSize') || '20', 10) || 20, 1),
      50
    );

    // A cursor is an opaque capability issued by this Worker. Raw or modified
    // Notion cursors are rejected before they can influence a cache key or an
    // authenticated backend request.
    const cursor = cursorToken
      ? await readCursorToken(cursorToken, env)
      : undefined;
    if (cursorToken && !cursor) {
      return jsonResponse({ error: 'Invalid cursor' }, 400);
    }

    // Cached at the edge rather than in KV — see src/cache.ts. This page does
    // not poll, but a KV write per cache refill is the same pattern that
    // exhausted the daily write quota on the capstone endpoint.
    // The versioned namespace avoids serving pre-fix entries containing raw
    // Notion cursors after deployment.
    const cacheIdentity = `${pageSize}/${encodeURIComponent(
      cursorToken || 'first'
    )}`;
    const key = cacheKey(
      request,
      `messages/v2/${cacheIdentity}`
    );

    const cached = await cacheGetJson<MessageListResponse>(key);
    if (cached) {
      return jsonResponse(cached);
    }

    const errorKey = cacheKey(request, `messages/v2-errors/${cacheIdentity}`);
    const cachedError = await cacheGetJson<MessageListError>(errorKey);
    if (cachedError) {
      return jsonResponse(cachedError, 502);
    }

    let pending = inFlightMessageLists.get(key.url);
    if (!pending) {
      pending = (async (): Promise<MessageListOutcome> => {
        const ip = clientIp(request);
        const rateKey = cacheKey(
          request,
          `messages/list-rate/${encodeURIComponent(ip)}`
        );
        const currentCount = await readCounter(rateKey);

        if (currentCount >= LIST_RATE_LIMIT_MAX) {
          return {
            body: {
              error: `Too many requests. Limit is ${LIST_RATE_LIMIT_MAX} uncached pages per hour.`,
            },
            status: 429,
          };
        }

        // Charge before Notion: failures still consume the integration's
        // request allowance and must count toward the public route's cap.
        await writeCounter(
          rateKey,
          currentCount + 1,
          LIST_RATE_LIMIT_WINDOW
        );

        // Query Notion for approved messages.
        const body: Record<string, unknown> = {
          filter: {
            property: 'Status',
            select: { equals: '已通过' },
          },
          sorts: [{ property: 'SubmittedAt', direction: 'descending' }],
          page_size: pageSize,
        };
        if (cursor) {
          body.start_cursor = cursor;
        }

        const res = await notionFetch(
          env,
          `/databases/${env.NOTION_DATABASE_ID}/query`,
          { method: 'POST', body: JSON.stringify(body) }
        );

        if (!res.ok) {
          const err = await res.text();
          console.error('Notion query error:', err);
          const failure = { error: 'Failed to fetch messages' };
          await cacheJson(errorKey, failure, ERROR_CACHE_TTL, null);
          return { body: failure, status: 502 };
        }

        const data = (await res.json()) as {
          results: NotionPage[];
          has_more: boolean;
          next_cursor: string | null;
        };

        const result: MessageListResponse = {
          messages: data.results.map(mapPageToMessage),
          hasMore: data.has_more,
          nextCursor: data.next_cursor
            ? await issueCursorToken(data.next_cursor, env)
            : null,
        };

        // Await the write so the in-flight entry is not released before the
        // response is available to the next request in this colo.
        await cacheJson(key, result, CACHE_TTL, null);
        return { body: result, status: 200 };
      })();
      inFlightMessageLists.set(key.url, pending);
    }

    try {
      const outcome = await pending;
      return jsonResponse(outcome.body, outcome.status);
    } finally {
      if (inFlightMessageLists.get(key.url) === pending) {
        inFlightMessageLists.delete(key.url);
      }
    }
  } catch (error) {
    console.error('GetMessages error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/messages
 * Creates a new message in Notion with Status="待审核".
 */
export async function handlePostMessage(
  request: Request,
  env: Env,
  ctx: ExecutionContext | null = null
): Promise<Response> {
  try {
    const body = (await request.json()) as {
      nickname?: string;
      content?: string;
      category?: string;
    };

    // Validate input
    const nickname = (body.nickname || '').trim();
    const content = (body.content || '').trim();
    const category = (body.category || '').trim();

    if (!nickname || nickname.length > 30) {
      return jsonResponse(
        { error: '昵称不能为空且不超过30个字符' },
        400
      );
    }
    if (!content || content.length > 500) {
      return jsonResponse(
        { error: '留言内容不能为空且不超过500个字符' },
        400
      );
    }
    if (category && !CATEGORIES.includes(category as (typeof CATEGORIES)[number])) {
      return jsonResponse({ error: '无效的分类' }, 400);
    }

    // Rate limiting by IP
    const ip = clientIp(request);
    // Throttling counter lives in the edge cache, not KV — see src/cache.ts.
    const rateKey = cacheKey(request, `messages/rate/${encodeURIComponent(ip)}`);
    const currentCount = await readCounter(rateKey);

    if (currentCount >= RATE_LIMIT_MAX) {
      return jsonResponse(
        { error: '提交过于频繁，请稍后再试（每小时最多5条）' },
        429
      );
    }

    // Create Notion page
    const now = new Date().toISOString();
    const res = await notionFetch(env, '/pages', {
      method: 'POST',
      body: JSON.stringify({
        parent: { database_id: env.NOTION_DATABASE_ID },
        properties: {
          Nickname: {
            title: [{ text: { content: nickname } }],
          },
          Content: {
            rich_text: [{ text: { content } }],
          },
          Category: {
            select: { name: category || '其他' },
          },
          Status: {
            select: { name: '待审核' },
          },
          SubmittedAt: {
            date: { start: now },
          },
          IP: {
            rich_text: [{ text: { content: ip } }],
          },
        },
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('Notion create error:', err);
      return jsonResponse({ error: 'Failed to submit message' }, 502);
    }

    await writeCounter(rateKey, currentCount + 1, RATE_LIMIT_WINDOW);

    return jsonResponse({
      message: '留言已提交，等待审核后将会显示',
    });
  } catch (error) {
    console.error('PostMessage error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

