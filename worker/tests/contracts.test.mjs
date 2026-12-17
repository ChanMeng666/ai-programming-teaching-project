import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { tsImport } from 'tsx/esm/api';

const { reserve, reserveRateLimit, LIMITS, HOUR } = await tsImport('../src/rate-limit.ts', import.meta.url);
const { generateEmbedding } = await tsImport('../src/rag.ts', import.meta.url);
const { cursorSigner } = await tsImport('../src/message-cursor.ts', import.meta.url);
// The site has a CommonJS package boundary while the Worker uses ESM.
const { orderProjects } = (await tsImport('../../src/components/CapstoneShowcase/projectOrder.js', import.meta.url)).default;
const { readVotedSet, writeVotedSet } = (await tsImport('../../src/components/CapstoneShowcase/voteStorage.js', import.meta.url)).default;
const { createChatDecoder } = (await tsImport('../../src/components/ChatWidget/chatStream.js', import.meta.url)).default;

test('the widget and session decoder preserve split SSE lines, UTF-8 and numeric zero', () => {
  const bytes = new TextEncoder().encode([
    ': keepalive', 'data: {"response":"中🌏"}', '', 'data: {"response":0}',
    'data: bad', 'data: {"response":"\\n next"}', 'data: [DONE]', '',
  ].join('\r\n'));
  const expected = '中🌏0\n next';
  for (let split = 0; split <= bytes.length; split++) {
    const read = createChatDecoder();
    assert.equal(read(bytes.slice(0, split)) + read(bytes.slice(split)) + read(), expected);
  }
  const read = createChatDecoder();
  assert.equal(Array.from(bytes, byte => read(Uint8Array.of(byte))).join('') + read(), expected);
  const tail = createChatDecoder();
  assert.equal(tail(new TextEncoder().encode('data: {"response":"last"}')), '');
  assert.equal(tail(), 'last');
});

test('each operation releases one reservation exactly an hour later', () => {
  assert.deepEqual(LIMITS, { chat: 30, submit: 5, list: 60, projects: 60 });
  for (const limit of Object.values(LIMITS)) {
    const times = Array.from({ length: limit }, (_, i) => i * 1000);
    assert.equal(reserve(times, HOUR - 1, limit), null);
    assert.deepEqual(reserve(times, HOUR, limit), [...times.slice(1), HOUR]);
    assert.equal(reserve([...times.slice(1), HOUR], HOUR + 1, limit), null);
  }
});

test('an unavailable limiter never authorizes upstream work', async () => {
  const unavailable = {
    idFromName: name => name,
    get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
  };
  await assert.rejects(reserveRateLimit(unavailable, 'chat', '192.0.2.1'), /limiter unavailable/);
});

test('the embedding path returns the synchronous vector and rejects incomplete model output', async () => {
  const vector = [0.3, 0.8];
  const embed = output => generateEmbedding({ AI: { run: async () => output } }, 'lesson');
  assert.deepEqual(await embed({ data: [vector] }), vector);
  await assert.rejects(embed({ request_id: 'pending' }), /no vector/);
  await assert.rejects(embed({ data: [] }), /no vector/);
});

test('cursors survive midnight but expire and cannot cross databases, page sizes or keys', async t => {
  const env = { NOTION_DATABASE_ID: 'test-board', CURSOR_SIGNING_KEY: 'local-only'.repeat(4) };
  let now = 120 * 24 * HOUR;
  t.mock.method(Date, 'now', () => now);
  const signer = await cursorSigner(env, 20);
  const token = await signer.issue('page/二');
  assert.equal(await signer.read(token), 'page/二');
  assert.equal(await (await cursorSigner(env, 10)).read(token), null);
  for (const changes of [{ NOTION_DATABASE_ID: 'new' }, { CURSOR_SIGNING_KEY: 'new-key-'.repeat(5) }]) {
    const rotated = await cursorSigner({ ...env, ...changes }, 20);
    assert.notEqual(rotated.cacheScope, signer.cacheScope);
    assert.equal(await rotated.read(token), null);
  }
  await assert.rejects(signer.issue('x'.repeat(513)));
  now += 24 * HOUR;
  assert.equal(await (await cursorSigner(env, 20)).read(token), 'page/二');
  now += 24 * HOUR;
  assert.equal(await (await cursorSigner(env, 20)).read(token), null);
});

test('permanent credentials keep their original order, regardless of live likes', async () => {
  const data = JSON.parse(await readFile(new URL('../../src/data/awards.json', import.meta.url), 'utf8'));
  const { awards } = data;
  const original = structuredClone(awards);
  const bySlug = slug => awards.find(a => a.slug === slug);
  const published = [
    { slug: 'late', votes: 1000, submittedAt: '2026-10-01' },
    { slug: 'early', votes: 0, submittedAt: '2026-09-01' },
    ...awards.map(a => ({ slug: a.slug, votes: a.rank * 10 })).reverse(),
  ];
  const sorted = orderProjects(published, bySlug);
  assert.deepEqual(sorted.map(p => p.slug), [...awards.map(a => a.slug), 'early', 'late']);
  assert.equal(published[0].slug, 'late');
  assert.deepEqual(awards, original);
});

test('old filled hearts survive without reading or rewriting a client ID', () => {
  const data = new Map([['capstoneShowcase.voted', '["demo"]']]);
  globalThis.window = { localStorage: {
    getItem(key) { assert.equal(key, 'capstoneShowcase.voted'); return data.get(key); },
    setItem(key, value) { data.set(key, value); },
  } };
  try {
    const votes = readVotedSet();
    assert.equal(votes.has('demo'), true);
    votes.add('other');
    writeVotedSet(votes);
    assert.deepEqual([...readVotedSet()], ['demo', 'other']);
    assert.equal(data.size, 1);
  } finally {
    delete globalThis.window;
  }
});

test('each Durable Object binding has exactly one SQLite migration', async () => {
  const config = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const tags = [...config.matchAll(/^tag = "(.+)"$/gm)].map(m => m[1]);
  assert.ok(tags.length > 0);
  assert.equal(new Set(tags).size, tags.length);
  const classes = [...config.matchAll(/^new_sqlite_classes = (\[.*\])$/gm)].flatMap(m => JSON.parse(m[1]));
  for (const name of ['RateLimiter', 'CapstoneVoteState']) {
    assert.equal(classes.filter(n => n === name).length, 1);
    assert.ok(config.includes('class_name = "' + name + '"'));
  }
  assert.match(config, /^workers_dev = false$/m);
});
