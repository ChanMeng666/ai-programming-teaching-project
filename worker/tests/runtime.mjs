import { build } from 'esbuild';
import { Miniflare, Response } from 'miniflare';
import { readFile } from 'node:fs/promises';

// Only this in-memory test bundle substitutes AI and the edge address.
// No Wrangler config secrets, remote bindings or production routes are loaded.
const config = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import worker from './src/index.ts';
      export * from './src/index.ts';
      export default {
        fetch(req, env, ctx) {
          const request = new Request(req);
          const ip = req.headers.get('x-test-ip');
          if (ip) request.headers.set('CF-Connecting-IP', ip);
          else request.headers.delete('CF-Connecting-IP');
          const AI = { run: async (model, body) => {
            const res = await fetch('https://ai.invalid/', {
              method: 'POST', body: JSON.stringify({ model, ...body })
            });
            if (!res.ok) throw new Error('Mock AI unavailable');
            return res.body;
          }};
          return worker.fetch(request, { ...env, AI }, ctx);
        }
      };
    `,
  },
  bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
});

export const visitor = '192.0.2.1';
export const origin = 'https://site.invalid';
export const message = { nickname: 'Tester', content: 'A message', category: '其他' };

export async function runtime(t, options = {}) {
  const calls = { pages: [], submissions: [], projects: [], ai: [], unexpected: [] };
  const mf = new Miniflare({
    host: '127.0.0.1', cf: false, modules: true,
    script: outputFiles[0].text,
    compatibilityDate: config.match(/compatibility_date = "([^"]+)"/)[1],
    compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: ['CAPSTONE_VOTES', 'CHAT_SESSIONS'],
    durableObjects: {
      RATE_LIMITER: { className: 'RateLimiter', useSQLite: true },
      CAPSTONE_VOTE_STATE: { className: 'CapstoneVoteState', useSQLite: true },
    },
    bindings: {
      NOTION_TOKEN: 'fake-integration', NOTION_DATABASE_ID: 'board',
      NOTION_CAPSTONE_DATABASE_ID: 'showcase', CURSOR_SIGNING_KEY: 'test-only-'.repeat(4),
      CORS_ORIGIN: origin, ...options.bindings,
    },
    // Intercept every external fetch. Unknown requests are test failures.
    outboundService: async (request) => {
      const url = new URL(request.url);
      const body = await request.json();
      if (url.hostname === 'ai.invalid') {
        calls.ai.push(body);
        return new Response(options.chatStream ?? 'data: {"response":"mock reply"}\n\ndata: [DONE]\n\n');
      }
      if (url.hostname === 'api.notion.com') {
        switch (url.pathname) {
          case '/v1/databases/showcase/query':
            calls.projects.push(body);
            return Response.json({ results: ['demo', 'other'].map(slug => ({
              id: slug, properties: {
                Title: { title: [{ text: { content: slug } }] },
                Slug: { rich_text: [{ text: { content: slug } }] },
              },
            })) });
          case '/v1/databases/board/query':
            calls.pages.push(body);
            if (options.pageError) return new Response('private details', { status: 503 });
            return Response.json({
              results: [{ id: 'page', properties: {
                IP: { rich_text: [{ text: { content: 'private address' } }] },
                Content: { rich_text: [{ text: { content: 'approved' } }] },
              }}],
              has_more: !body.start_cursor,
              next_cursor: body.start_cursor ? null : 'next-page',
            });
          case '/v1/pages':
            calls.submissions.push(body);
            return new Response('{}', { status: options.submitError ? 503 : 200 });
        }
      }
      calls.unexpected.push(url.hostname);
      return new Response(null, { status: 502 });
    },
  });
  t.after(async () => {
    await mf.dispose();
    if (calls.unexpected.length) throw new Error('Unexpected outbound call');
  });
  const kv = await mf.getKVNamespace('CAPSTONE_VOTES');
  const send = (path, body, ip = visitor, headers = {}) =>
    mf.dispatchFetch('https://worker.invalid/api/' + path, {
      credentials: 'omit',
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: { origin, 'x-test-ip': ip, 'Content-Type': 'application/json', ...headers },
    });
  const vote = (action, ip = visitor, slug = 'demo', extra = {}) =>
    send('capstones/vote', { action, slug, ...extra }, ip);
  return { calls, kv, send, vote, mf };
}
