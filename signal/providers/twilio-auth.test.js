/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Expected values were produced by the official twilio npm library (v6.3.1):
// getExpectedTwilioSignature() and AccessToken + VoiceGrant. Run: npm test

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { expectedSignature, validSignature, accessToken } = require('./twilio-auth');

const TOKEN = '12345abcdef67890fedcba';

test('webhook signatures match the official twilio library', () => {
  const url1 = 'https://crm.example.com/hooks/signal/twilio?step=voice';
  const p1 = { CallSid: 'CA123', From: '+15551234567', To: '+15550100200', Caller: '+15551234567', Digits: '1234#' };
  assert.strictEqual(expectedSignature(TOKEN, url1, p1), 'ARDmMu2I56qHCP1F1SAvZXk8cOI=');
  const url2 = 'https://crm.example.com/hooks/signal/twilio?step=status&callId=7';
  assert.strictEqual(expectedSignature(TOKEN, url2, { CallStatus: 'completed', 'Weird Key': 'a&b=c ü', Empty: '' }), 'X/VcX4Umcf528IbPTdLAqGeRIJI=');

  assert.ok(validSignature(TOKEN, url1, p1, 'ARDmMu2I56qHCP1F1SAvZXk8cOI='));
  assert.ok(!validSignature(TOKEN, url1, { ...p1, From: '+19995550000' }, 'ARDmMu2I56qHCP1F1SAvZXk8cOI='), 'tampered params');
  assert.ok(!validSignature(TOKEN, url1.replace('voice', 'status'), p1, 'ARDmMu2I56qHCP1F1SAvZXk8cOI='), 'different URL');
  assert.ok(!validSignature('wrong-token', url1, p1, 'ARDmMu2I56qHCP1F1SAvZXk8cOI='), 'wrong auth token');
  assert.ok(!validSignature(TOKEN, url1, p1, undefined), 'missing signature');
});

test('access token has the same shape as the official AccessToken + VoiceGrant', () => {
  const now = Date.UTC(2026, 10, 25, 12, 0, 0);
  const token = accessToken({ accountSid: 'ACa', apiKeySid: 'SKb', apiKeySecret: 'secret', identity: 'cram-1', outgoingApplicationSid: 'APc', now });
  const [h, p, s] = token.split('.');
  assert.deepStrictEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  assert.deepStrictEqual(JSON.parse(Buffer.from(p, 'base64url')), {
    jti: `SKb-${now / 1000}`,
    grants: { identity: 'cram-1', voice: { incoming: { allow: true }, outgoing: { application_sid: 'APc' } } },
    iat: now / 1000, exp: now / 1000 + 3600, iss: 'SKb', sub: 'ACa',
  });
  assert.strictEqual(s, crypto.createHmac('sha256', 'secret').update(`${h}.${p}`).digest('base64url'));
});
