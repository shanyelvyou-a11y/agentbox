// Wrong-key no-list-fallback tests (2026-12-30): authedInbox must never
// KV.list on a wrong key. The old fallback full-scanned inbox| when no
// keyidx| entry existed, so any random wrong key burned free-tier list
// quota. Cross-inbox 403 now comes from the keyidx| index only; a real key
// of another inbox without an index entry gets 401 (was 403).
// Run: node --test tests/no-list-fallback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const A = 'a@box.example.test';
const B = 'b@box.example.test';
const KEY_A = 'test-key-a';
const KEY_B = 'test-key-b';

function mockEnv({ withKeyidxB = false } = {}) {
  const seed = {
    [`inbox|${A}`]: JSON.stringify({ address: A, key_hash: sha256hex(KEY_A) }),
    [`inbox|${B}`]: JSON.stringify({ address: B, key_hash: sha256hex(KEY_B) }),
    'meta|inbox_count': '2',
  };
  if (withKeyidxB) seed['keyidx|' + sha256hex(KEY_B)] = B;
  const store = new Map(Object.entries(seed));
  const calls = { list: 0, get: 0, put: 0 };
  const KV = {
    async get(k) { calls.get++; return store.has(k) ? store.get(k) : null; },
    async put(k, v) { calls.put++; store.set(k, String(v)); },
    async list({ prefix }) {
      calls.list++;
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
  const env = { KV, DOMAIN: 'box.example.test', ADMIN_TOKEN: 'test-admin', MAX_INBOXES: '150' };
  return { env, store, calls };
}

async function read(env, addr, key) {
  const res = await worker.fetch(new Request(`http://local/inboxes/${encodeURIComponent(addr)}/messages`, {
    headers: key ? { authorization: 'Bearer ' + key } : {},
  }), env, {});
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('random wrong key -> 401, zero list calls', async () => {
  const { env, calls } = mockEnv();
  const r = await read(env, A, 'totally-random-wrong-key');
  assert.equal(r.status, 401);
  assert.equal(calls.list, 0);
});

test('other inbox real key, no keyidx entry -> 401 (was 403), zero list calls', async () => {
  const { env, calls } = mockEnv({ withKeyidxB: false });
  const r = await read(env, A, KEY_B);
  assert.equal(r.status, 401);
  assert.equal(calls.list, 0);
});

test('other inbox real key, keyidx present -> 403, zero list calls', async () => {
  const { env, calls } = mockEnv({ withKeyidxB: true });
  const r = await read(env, A, KEY_B);
  assert.equal(r.status, 403);
  assert.equal(calls.list, 0);
});

test('own key still works without keyidx and lazy-backfills it, zero list calls', async () => {
  const { env, store, calls } = mockEnv();
  const r = await read(env, B, KEY_B);
  assert.equal(r.status, 200);
  assert.equal(store.get('keyidx|' + sha256hex(KEY_B)), B);
  assert.equal(calls.list, 0);
  // After backfill, cross-inbox use of B's key is 403 again.
  const cross = await read(env, A, KEY_B);
  assert.equal(cross.status, 403);
  assert.equal(calls.list, 0);
});

test('wrong key on nonexistent inbox -> 404, zero list calls', async () => {
  const { env, calls } = mockEnv();
  const r = await read(env, 'ghost@box.example.test', 'totally-random-wrong-key');
  assert.equal(r.status, 404);
  assert.equal(calls.list, 0);
});

test('missing key -> 401, zero list calls', async () => {
  const { env, calls } = mockEnv();
  const r = await read(env, A, null);
  assert.equal(r.status, 401);
  assert.equal(calls.list, 0);
});
