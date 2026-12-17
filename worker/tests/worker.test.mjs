import assert from 'node:assert/strict';
import test from 'node:test';
import { message, origin, runtime, visitor } from './runtime.mjs';

test('public health checks and protected setup routes keep their existing access rules', async t => {
  const { send, calls } = await runtime(t);
  assert.equal((await (await send('health')).json()).status, 'ok');
  for (const route of ['messages/setup', 'capstones/setup', 'capstones/admin', 'seed', 'seed/delete']) {
    assert.equal((await send(route, {})).status, 401);
  }
  assert.equal(calls.submissions.length, 0);
  assert.equal(calls.projects.length, 0);
});

test('chat retains streaming, sessions and CORS; validation precedes AI reservations', async t => {
  const { send, calls, mf } = await runtime(t);
  for (const text of ['   ', 'a'.repeat(4001)]) {
    assert.equal((await send('chat', { message: text })).status, 400);
  }
  assert.equal((await send('chat', { message: 'test' }, '', { 'X-Forwarded-For': visitor })).status, 403);
  assert.equal(calls.ai.length, 0);
  const first = await send('chat', { message: '  hello  ' });
  const sessionId = first.headers.get('X-Session-Id');
  assert.ok(sessionId);
  assert.equal(first.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal(first.headers.get('Access-Control-Expose-Headers'), 'X-Session-Id');
  assert.equal(first.headers.get('Content-Type'), 'text/event-stream');
  assert.match(await first.text(), /mock reply/);
  assert.equal(calls.ai[0].model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.equal(calls.ai[0].stream, true);
  const sessions = await mf.getKVNamespace('CHAT_SESSIONS');
  const session = await sessions.get(sessionId, 'json');
  assert.deepEqual(session.messages.map(m => m.content), ['hello', 'mock reply']);
  const statuses = await Promise.all(Array.from({ length: 32 }, async () => {
    const response = await send('chat', { message: 'question' });
    await response.text();
    return response.status;
  }));
  assert.equal(statuses.filter(s => s === 429).length, 3);
  assert.equal(calls.ai.length, 30);
  const other = await send('chat', { message: 'another source' }, '192.0.2.2');
  assert.equal(other.status, 200);
  await other.text();
});

test('chat forwards the original bytes and stores the full reply including the final line', async t => {
  const chatStream = 'data: {"response":"课程"}\n\ndata: {"response":0}\n\ndata: {"response":"!"}';
  const { send, mf } = await runtime(t, { chatStream });
  const response = await send('chat', { message: 'hello' });
  assert.equal(await response.text(), chatStream);
  const sessions = await mf.getKVNamespace('CHAT_SESSIONS');
  const session = await sessions.get(response.headers.get('X-Session-Id'), 'json');
  assert.deepEqual(session.messages.map(m => m.content), ['hello', '课程0!']);
});

test('message writes reserve before Notion, stay moderated and have an independent read budget', async t => {
  const { send, calls } = await runtime(t);
  assert.equal((await send('messages', { ...message, nickname: '' })).status, 400);
  const results = await Promise.all(Array.from({ length: 9 }, () => send('messages', message)));
  assert.equal(results.filter(r => r.status === 200).length, 5);
  assert.equal(results.filter(r => r.status === 429).length, 4);
  assert.equal(calls.submissions.length, 5);
  assert.equal(calls.submissions[0].properties.Status.select.name, '待审核');
  assert.equal((await send('messages')).status, 200);
});

test('failed submissions still count, and provider errors are cached without private details', async t => {
  const { send, calls } = await runtime(t, { pageError: true, submitError: true });
  for (let i = 0; i < 6; i++) {
    assert.equal((await send('messages', message)).status, i < 5 ? 502 : 429);
  }
  assert.equal(calls.submissions.length, 5);
  for (let i = 0; i < 2; i++) {
    const result = await send('messages');
    assert.equal(result.status, 502);
    assert.doesNotMatch(await result.text(), /private details/);
  }
  assert.equal(calls.pages.length, 1);
});

test('only approved results use signed pagination; stale tokens stop before Notion', async t => {
  const { send, calls } = await runtime(t);
  const pages = await Promise.all(Array.from({ length: 6 }, () => send('messages?pageSize=20')));
  const first = await pages[0].json();
  assert.equal(calls.pages.length, 1);
  assert.equal(calls.pages[0].filter.select.equals, '已通过');
  assert.equal(first.messages[0].content, 'approved');
  assert.doesNotMatch(JSON.stringify(first), /private address/);
  assert.ok(first.hasMore && first.nextCursor !== 'next-page');
  const token = first.nextCursor;
  for (const cursor of ['next-page', token + 'x', 'x'.repeat(769), 'v1.bad.bad.bad']) {
    assert.equal((await send('messages?cursor=' + cursor)).status, 400);
  }
  assert.equal((await send('messages?pageSize=40&cursor=' + token)).status, 400);
  assert.equal(calls.pages.length, 1);
  const next = await send('messages?cursor=' + token);
  assert.equal(next.status, 200);
  assert.equal((await next.json()).nextCursor, null);
  assert.equal(calls.pages[1].start_cursor, 'next-page');
  assert.equal((await send('messages?cursor=' + token)).status, 200);
  assert.equal(calls.pages.length, 2);
});

test('a missing dedicated cursor key never falls back to Notion credentials', async t => {
  const { send, calls } = await runtime(t, { bindings: { CURSOR_SIGNING_KEY: '' } });
  assert.equal((await send('messages')).status, 503);
  assert.equal(calls.pages.length, 0);
});

test('identical cold reads share one reservation; throttling stays specific to the caller', async t => {
  const { send, calls, mf } = await runtime(t);
  const ns = await mf.getDurableObjectNamespace('RATE_LIMITER');
  const stub = ns.get(ns.idFromName('list:' + visitor));
  // Leave two slots in the local budget. Exercise only ordinary page reads.
  for (let i = 0; i < 58; i++) {
    const reservation = await stub.fetch('https://limiter/list', { method: 'POST' });
    assert.equal(reservation.status, 204);
  }
  const first = await Promise.all(Array.from({ length: 5 }, () => send('messages')));
  assert.ok(first.every(r => r.status === 200));
  const { nextCursor } = await first[0].json();
  assert.equal((await send('messages?cursor=' + nextCursor)).status, 200);
  assert.equal((await send('messages')).status, 200);
  assert.equal((await send('messages?pageSize=10')).status, 429);
  assert.equal(calls.pages.length, 2);
  assert.equal((await send('messages?pageSize=10', undefined, '192.0.2.2')).status, 200);
  assert.equal(calls.pages.length, 3);
});

test('legacy totals are immutable, imported once, and consistent for old and new clients', async t => {
  const { kv, vote, send, calls } = await runtime(t);
  await kv.put('cap:count:demo', '23');
  await kv.put('cap:voted:old:demo', '1');
  const list = async () => (await (await send('capstones')).json()).projects.map(p => p.votes);
  assert.deepEqual(await list(), [23, 0]);
  assert.equal((await vote('add', visitor, 'unknown')).status, 404);
  assert.equal((await vote('add', '')).status, 403);
  assert.equal((await vote('invalid')).status, 400);
  assert.equal((await (await vote('remove')).json()).votes, 23);
  assert.deepEqual(await (await vote('add', visitor, 'demo', { clientId: 'old-client' })).json(),
    { slug: 'demo', votes: 24, voted: true });
  const sameSource = await send('capstones/vote', { slug: 'demo', clientId: 'second-client', action: 'add' },
    visitor, { 'User-Agent': 'another browser' });
  assert.equal((await sameSource.json()).votes, 24);
  assert.deepEqual(await list(), [24, 0]);
  assert.equal(await kv.get('cap:count:demo'), '23');
  assert.equal(await kv.get('cap:voted:old:demo'), '1');
  assert.equal((await kv.list()).keys.length, 2);
  // A change to the test fixture after import must not replace live state.
  await kv.put('cap:count:demo', '99');
  assert.equal((await (await vote('remove')).json()).votes, 23);
  assert.deepEqual(await list(), [23, 0]);
  assert.equal(calls.projects.length, 1);
});

test('concurrent likes and removals keep distinct visitors and the baseline intact', async t => {
  const { kv, send, vote } = await runtime(t);
  await kv.put('cap:count:demo', '11');
  const sources = Array.from({ length: 8 }, (_, i) => '192.0.2.' + (i + 1));
  const together = async (action, ips) => {
    const responses = await Promise.all(ips.flatMap(ip => [vote(action, ip), vote(action, ip)]));
    assert.ok(responses.every(r => r.status === 200));
  };
  await together('add', sources);
  await together('remove', sources.slice(0, 4));
  const listed = await (await send('capstones')).json();
  assert.equal(listed.projects[0].votes, 15);
  assert.equal(await kv.get('cap:count:demo'), '11');
});

test('vote budget is atomic across projects, charging only state changes', async t => {
  const { vote } = await runtime(t);
  for (let i = 0; i < 14; i++) {
    assert.equal((await vote('add')).status, 200);
    assert.equal((await vote('remove')).status, 200);
  }
  assert.equal((await vote('add')).status, 200);
  const last = await Promise.all([vote('remove'), vote('add', visitor, 'other')]);
  assert.deepEqual(last.map(r => r.status).sort(), [200, 429]);
  const accepted = last.findIndex(r => r.status === 200);
  assert.equal((await (accepted ? vote('add', visitor, 'other') : vote('remove'))).status, 200);
  assert.equal((await vote('add', '192.0.2.3')).status, 200);
});

test('a malformed legacy total aborts the import instead of becoming zero', async t => {
  const { kv, send } = await runtime(t);
  await kv.put('cap:count:demo', '20');
  await kv.put('cap:count:other', 'broken');
  assert.equal((await send('capstones')).status, 500);
  await kv.put('cap:count:demo', '21');
  await kv.put('cap:count:other', '37');
  const restored = await (await send('capstones')).json();
  assert.deepEqual(restored.projects.map(p => p.votes), [21, 37]);
});
