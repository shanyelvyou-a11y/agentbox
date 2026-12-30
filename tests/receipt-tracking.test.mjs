import assert from 'node:assert/strict';

// Mock KV store
class MockKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.get(key) || null;
  }
  async put(key, value) {
    this.store.set(key, value);
  }
}

// Inline reportOutcome from smart-inbox.js
async function reportOutcome(env, address, messageId, outcome) {
  const allowed = ['correct_code', 'wrong_code', 'phishing', 'spam', 'legitimate', 'acted', 'ignored', 'other'];
  if (!allowed.includes(outcome)) return { error: 'invalid outcome' };
  const key = `msg|${address}|${messageId}`;
  const raw = await env.KV.get(key);
  if (!raw) return { error: 'message not found' };
  const msg = JSON.parse(raw);
  msg.outcome = { category: outcome, reported_at: new Date().toISOString() };
  await env.KV.put(key, JSON.stringify(msg));
  const counterKey = `smart|no-receipt|${address}`;
  const counter = outcome === 'ignored' ? Number(await env.KV.get(counterKey) || 0) + 1 : 0;
  await env.KV.put(counterKey, String(counter));
  return { ok: true, no_receipt_count: counter, auto_act_downgraded: counter >= 5 };
}

const kv = new MockKV();
const env = { KV: kv };
const box = 'test@example.com';

// Setup messages
for (let i = 1; i <= 7; i++) {
  await kv.put(`msg|${box}|m${i}`, JSON.stringify({ 
    id: `m${i}`, 
    judgment: { action: 'auto_act', category: 'verification_code' } 
  }));
}

// Test: 5 consecutive ignored triggers downgrade
let r1 = await reportOutcome(env, box, 'm1', 'ignored');
assert.equal(r1.no_receipt_count, 1);
assert.equal(r1.auto_act_downgraded, false);

let r2 = await reportOutcome(env, box, 'm2', 'ignored');
assert.equal(r2.no_receipt_count, 2);

let r3 = await reportOutcome(env, box, 'm3', 'ignored');
assert.equal(r3.no_receipt_count, 3);

let r4 = await reportOutcome(env, box, 'm4', 'ignored');
assert.equal(r4.no_receipt_count, 4);

let r5 = await reportOutcome(env, box, 'm5', 'ignored');
assert.equal(r5.no_receipt_count, 5);
assert.equal(r5.auto_act_downgraded, true);

// Test: Any receipt resets counter
let r6 = await reportOutcome(env, box, 'm6', 'correct_code');
assert.equal(r6.no_receipt_count, 0);
assert.equal(r6.auto_act_downgraded, false);

// Test: Counter starts fresh after reset
let r7 = await reportOutcome(env, box, 'm7', 'ignored');
assert.equal(r7.no_receipt_count, 1);

console.log('Receipt tracking tests: 9 assertions passed');
