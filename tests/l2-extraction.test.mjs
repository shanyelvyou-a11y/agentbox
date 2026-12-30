import assert from 'node:assert/strict';
import { l2Extract } from '../src/l2-extraction.js';

// Test 1: L2 finds code that L1 might miss (spaced digits)
const t1 = l2Extract('Your verification code is 1 2 3 4 5 6', '');
assert.equal(t1.code, '123456');
assert.equal(t1.code_conf, 'high');

// Test 2: L2 finds link that L1 might miss (action keyword in URL)
const t2 = l2Extract('Click here', '<a href="https://example.com/confirm-account">here</a>');
assert.equal(t2.link, 'https://example.com/confirm-account');

// Test 3: hyphen-chain code
const t3 = l2Extract('Code: AB12-CD34', '');
assert.equal(t3.code, 'AB12CD34');

// Test 4: Google-style prefix removal
const t4 = l2Extract('Your code is G-123456', '');
assert.equal(t4.code, '123456');

// Test 5: conflict detection
const t5 = l2Extract('Code 123456 or maybe 789012', '');
assert.equal(t5.code, null);
assert.equal(t5.code_conf, 'conflict');
assert.equal(t5.candidates.length, 2);

console.log('L2 extraction tests: 7 assertions passed');
