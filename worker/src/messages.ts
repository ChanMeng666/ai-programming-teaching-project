import type { Env } from './types';
import { notionFetch, type NotionRichText } from './notion';
import { jsonResponse, clientIp } from './http';
import { cacheKey } from './cache';
import { cursorSigner } from './message-cursor';
import { cachedNotionList } from './notion-cache';
import { LIMITS, reserveRateLimit } from './rate-limit';

const readPage = cachedNotionList<{
  messages: MessageResponse[];
  hasMore: boolean;
  nextCursor: string | null;
}>('list', 300);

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

export async function handleGetMessages(request: Request, env: Env): Promise<Response> {
  try {
    const ip = clientIp(request);
    if (!ip) return jsonResponse({ error: 'Unable to verify request source.' }, 403);
    const params = new URL(request.url).searchParams;
    const token = params.get('cursor');
    const size = Math.min(Math.max(parseInt(params.get('pageSize') || '20', 10) || 20, 1), 50);
    const signer = await cursorSigner(env, size);
    const cursor = token ? await signer.read(token) : null;
    if (token && !cursor) return jsonResponse({ error: 'Invalid cursor' }, 400);

    const key = cacheKey(request, `messages/v2/${signer.cacheScope}/${token || 'first'}`);
    const page = await readPage(env, ip, key, async () => {
      const res = await notionFetch(env, `/databases/${env.NOTION_DATABASE_ID}/query`, {
        method: 'POST',
        body: JSON.stringify({
          filter: { property: 'Status', select: { equals: '已通过' } },
          sorts: [{ property: 'SubmittedAt', direction: 'descending' }],
          page_size: size,
          start_cursor: cursor ?? undefined,
        }),
      });
      if (!res.ok) throw new Error('Notion query failed');
      const data = (await res.json()) as {
        results: NotionPage[];
        has_more: boolean;
        next_cursor: string | null;
      };
      return {
        messages: data.results.map(mapPageToMessage),
        hasMore: data.has_more,
        nextCursor: data.next_cursor ? await signer.issue(data.next_cursor) : null,
      };
    });
    if (page.status === 429) {
      return jsonResponse({ error: `Too many requests. Limit is ${LIMITS.list} uncached pages per hour.` }, 429);
    }
    if (page.status === 502) return jsonResponse({ error: 'Failed to fetch messages' }, 502);
    return jsonResponse(page.data);
  } catch {
    return jsonResponse({ error: 'Message board temporarily unavailable' }, 503);
  }
}

/**
 * POST /api/messages
 * Creates a new message in Notion with Status="待审核".
 */
export async function handlePostMessage(
  request: Request,
  env: Env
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
    if (!ip) return jsonResponse({ error: 'Unable to verify request source.' }, 403);
    if (!(await reserveRateLimit(env.RATE_LIMITER, 'submit', ip))) {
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
      return jsonResponse({ error: 'Failed to submit message' }, 502);
    }

    return jsonResponse({
      message: '留言已提交，等待审核后将会显示',
    });
  } catch (error) {
    console.error('PostMessage error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
}

