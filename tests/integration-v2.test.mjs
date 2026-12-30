import assert from 'node:assert/strict';
import { processMessage } from '../src/smart-inbox-v2.js';

// Test with mock API (no real calls)
const mockFetch = async (url, opts) => {
  if (url.includes('api.example.com')) {
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              category: 'verification_code',
              action: 'auto_act',
              confidence: 0.97,
              reason_codes: ['clear_code_pattern']
            })
          }
        }]
      })
    };
  }
  if (url.includes('cloudflare')) {
    return {
      ok: true,
      json: async () => ({
        result: {
          response: JSON.stringify({
            phishing_likelihood: 0.2,
            reasoning: 'legitimate service'
          })
        }
      })
    };
  }
  throw new Error('unexpected URL');
};

const msg = {
  from: 'auth@google.com',
  subject: 'Your verification code',
  text: 'Your code is 123456',
  html: '<p>Your code is 123456</p>',
  auth_results: 'spf=pass; dkim=pass; dmarc=pass'
};

const judgment = await processMessage(msg, {
  apiKey: 'test-key',
  accountId: 'test-account',
  trustedSender: true,
  noReceiptCount: 0,
  fetchImpl: mockFetch
});

// L1 failed to extract code (regex mismatch), L2 found it, creates conflict -> escalate
assert.equal(judgment.category, 'verification_code');
assert.equal(judgment.action, 'escalate');
assert.ok(judgment.reasons.includes('layer_disagreement'));
assert.equal(judgment.shadow, true);
assert.ok(judgment.l0);
assert.ok(judgment.l1);
assert.ok(judgment.l2);
assert.ok(judgment.clef);
assert.ok(judgment.haiku);
assert.equal(judgment.haiku.error, undefined);

// Test fail-closed on model error
const judgment2 = await processMessage(msg, {
  apiKey: '',
  trustedSender: true,
  noReceiptCount: 0,
  fetchImpl: mockFetch
});

assert.equal(judgment2.action, 'deliver');
assert.ok(judgment2.reasons.includes('model_error_fail_closed'));

// Test no-receipt downgrade (no conflict case)
const msg2 = {
  from: 'auth@google.com',
  subject: 'Your verification code',
  text: 'Your code: 123456',
  html: '<p>Your code: 123456</p>',
  auth_results: 'spf=pass; dkim=pass; dmarc=pass'
};

const judgment3 = await processMessage(msg2, {
  apiKey: 'test-key',
  trustedSender: true,
  noReceiptCount: 5,
  fetchImpl: mockFetch
});

// This one should not escalate (both L1 and L2 agree on code extraction)
assert.equal(judgment3.action, 'deliver');
assert.ok(judgment3.reasons.includes('no_receipt_downgrade'));

console.log('Integration v2 tests: 14 assertions passed');
