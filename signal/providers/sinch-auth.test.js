/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Checks Sinch signing against the test vectors Sinch publishes.
// Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const { sign, md5Base64, verifyCallback, registrationToken, basicAuth } = require('./sinch-auth');

test('callback signature matches Sinch callback-signed-request example', () => {
  const body = '{"event":"ace","callid":"822aa4b7-05b4-4d83-87c7-1f835ee0b6f6_257","timestamp":"2014-09-24T10:59:41Z","version":1}';
  const req = { method: 'POST', body, contentType: 'application/json', timestamp: '2014-09-24T10:59:41Z', path: '/sinch/callback/ace' };
  assert.strictEqual(md5Base64(body), 'REWF+X220L4/Gw1spXOU7g==');
  assert.strictEqual(sign('BeIukql3pTKJ8RGL5zo0DA==', req), 'Tg6fMyo8mj9pYfWQ9ssbx3Tc1BNC87IEygAfLbJqZb4=');

  const headers = {
    authorization: 'application 669E367E-6BBA-48AB-AF15-266871C28135:Tg6fMyo8mj9pYfWQ9ssbx3Tc1BNC87IEygAfLbJqZb4=',
    'x-timestamp': req.timestamp,
    'content-type': req.contentType,
  };
  const base = { key: '669E367E-6BBA-48AB-AF15-266871C28135', secret: 'BeIukql3pTKJ8RGL5zo0DA==', method: 'POST', path: req.path, headers, rawBody: Buffer.from(body), maxSkewMs: 0 };
  assert.ok(verifyCallback(base));
  assert.ok(!verifyCallback({ ...base, rawBody: Buffer.from(body.replace('ace', 'ice')) }), 'tampered body rejected');
  assert.ok(!verifyCallback({ ...base, key: 'someone-else' }), 'other application rejected');
  assert.ok(!verifyCallback({ ...base, maxSkewMs: 60000 }), 'stale timestamp rejected');
  assert.ok(!verifyCallback({ ...base, headers: { ...headers, authorization: undefined } }), 'unsigned rejected');
});

test('Basic auth header for REST calls', () => {
  assert.strictEqual(basicAuth('key', 'c2VjcmV0'), `Basic ${Buffer.from('key:c2VjcmV0').toString('base64')}`);
});

test('registration JWT matches Sinch reference implementation', () => {
  const token = registrationToken({
    key: 'a32e5a8d-f7d8-411c-9645-9038e8dd051d',
    secret: 'ax8hTTQJF0OPXL32r1LHMA==',
    userId: 'foo',
    nonce: '6b438bda-2d5c-4e8c-92b0-39f20a94b34e',
    now: new Date('2018-01-02T03:04:05Z'),
  });
  assert.strictEqual(token, 'eyJhbGciOiJIUzI1NiIsImtpZCI6ImhrZGZ2MS0yMDE4MDEwMiJ9.eyJleHAiOjE1MTQ4NjI4NDUsImlhdCI6MTUxNDg2MjI0NSwiaXNzIjoiLy9ydGMuc2luY2guY29tL2FwcGxpY2F0aW9ucy9hMzJlNWE4ZC1mN2Q4LTQxMWMtOTY0NS05MDM4ZThkZDA1MWQiLCJub25jZSI6IjZiNDM4YmRhLTJkNWMtNGU4Yy05MmIwLTM5ZjIwYTk0YjM0ZSIsInN1YiI6Ii8vcnRjLnNpbmNoLmNvbS9hcHBsaWNhdGlvbnMvYTMyZTVhOGQtZjdkOC00MTFjLTk2NDUtOTAzOGU4ZGQwNTFkL3VzZXJzL2ZvbyJ9.10N-QAvRK0-dacox5X5YusK7C0AWb-kZLiNNTKLQw8I');
});
