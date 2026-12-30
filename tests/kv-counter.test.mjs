// KV counter-key tests (2026-12-30): /health, homepage and the create-inbox
// capacity check must read meta|inbox_count instead of KV.list (free-tier
// list quota). Run: node --test tests/kv-counter.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function mockEnv({ seed = {}, listFails = false, maxInboxes = '150' } = {}) {
  const store = new Map(Object.entries(seed));
  const calls = { list: 0, get: 0, put: 0 };
  const KV = {
    async get(k) { calls.get++; return store.has(k) ? store.get(k) : null; },
    async put(k, v) { calls.put++; store.set(k, String(v)); },
    async list({ prefix }) {
      calls.list++;
      if (listFails) throw new Error('KV list quota exhausted (mock)');
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
  const env = { KV, DOMAIN: 'box.example.test', ADMIN_TOKEN: 'test-admin', MAX_INBOXES: maxInboxes };
  return { env, store, calls };
}

const inboxSeed = (name) => [`inbox|${name}@box.example.test`, JSON.stringify({ address: `${name}@box.example.test` })];

async function health(env) {
  const res = await worker.fetch(new Request('http://local/health'), env, {});
  return { status: res.status, body: await res.json() };
}

async function create(env, name) {
  const res = await worker.fetch(new Request('http://local/inboxes', {
    method: 'POST',
    headers: { authorization: 'Bearer test-admin', 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  }), env, {});
  return { status: res.status, body: await res.json() };
}

test('health reads counter key, never lists', async () => {
  const { env, calls } = mockEnv({ seed: { 'meta|inbox_count': '42', ...Object.fromEntries([inboxSeed('a')]) } });
  const r = await health(env);
  assert.equal(r.status, 200);
  assert.equal(r.body.inboxes, 42);
  assert.equal(calls.list, 0);
});

test('homepage reads counter key, never lists', async () => {
  const { env, calls } = mockEnv({ seed: { 'meta|inbox_count': '7' } });
  const res = await worker.fetch(new Request('http://local/'), env, {});
  assert.equal(res.status, 200);
  assert.match(await res.text(), /当前邮箱数：7/);
  assert.equal(calls.list, 0);
});

test('missing counter: one calibration list, then seeded', async () => {
  const seed = Object.fromEntries([inboxSeed('a'), inboxSeed('b'), inboxSeed('c')]);
  const { env, store, calls } = mockEnv({ seed });
  const r1 = await health(env);
  assert.equal(r1.body.inboxes, 3);
  assert.equal(calls.list, 1);
  assert.equal(store.get('meta|inbox_count'), '3');
  const r2 = await health(env);
  assert.equal(r2.body.inboxes, 3);
  assert.equal(calls.list, 1, 'second health must not list again');
});

test('create inbox: capacity check + bump use counter, never list', async () => {
  const { env, store, calls } = mockEnv({ seed: { 'meta|inbox_count': '5' } });
  const r = await create(env, 'newbox');
  assert.equal(r.status, 201);
  assert.equal(store.get('meta|inbox_count'), '6');
  assert.equal(calls.list, 0);
});

test('create at capacity: 429 from counter, never list', async () => {
  const { env, calls } = mockEnv({ seed: { 'meta|inbox_count': '2' }, maxInboxes: '2' });
  const r = await create(env, 'overflow');
  assert.equal(r.status, 429);
  assert.equal(r.body.current, 2);
  assert.equal(calls.list, 0);
});

test('create with missing counter: calibrates once, count includes new inbox', async () => {
  const seed = Object.fromEntries([inboxSeed('a'), inboxSeed('b')]);
  const { env, store, calls } = mockEnv({ seed });
  const r = await create(env, 'third');
  assert.equal(r.status, 201);
  assert.equal(store.get('meta|inbox_count'), '3');
  assert.equal(calls.list, 1, 'exactly one calibration list');
});

test('list quota exhausted + no counter: health degrades to null, not 500', async () => {
  const { env } = mockEnv({ listFails: true });
  const r = await health(env);
  assert.equal(r.status, 200);
  assert.equal(r.body.inboxes, null);
  const home = await worker.fetch(new Request('http://local/'), env, {});
  assert.equal(home.status, 200);
  assert.match(await home.text(), /当前邮箱数：—/);
});

test('corrupt counter value recalibrates', async () => {
  const seed = { 'meta|inbox_count': 'garbage', ...Object.fromEntries([inboxSeed('a')]) };
  const { env, store } = mockEnv({ seed });
  const r = await health(env);
  assert.equal(r.body.inboxes, 1);
  assert.equal(store.get('meta|inbox_count'), '1');
});
