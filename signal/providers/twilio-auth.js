/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Twilio webhook signatures and browser (Voice SDK) access tokens, without the
// twilio npm package. Checked against the official library in twilio-auth.test.js.

const crypto = require('crypto');

const base64url = (value) => Buffer.from(value).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// X-Twilio-Signature: Base64(HMAC-SHA1(authToken, fullUrl + each POST param name+value, sorted by name)).
function expectedSignature(authToken, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, key) => {
    const values = Array.isArray(params[key]) ? params[key] : [params[key]];
    return acc + values.map((v) => key + v).join('');
  }, url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

function validSignature(authToken, url, params, signature) {
  if (!signature) return false;
  const expected = Buffer.from(expectedSignature(authToken, url, params));
  const given = Buffer.from(String(signature));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Access token for the Twilio Voice JavaScript SDK (lets the browser make and take calls).
function accessToken({ accountSid, apiKeySid, apiKeySecret, identity, outgoingApplicationSid, ttlSeconds = 3600, now = Date.now() }) {
  const iat = Math.floor(now / 1000);
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${apiKeySid}-${iat}`,
    grants: {
      identity,
      voice: { incoming: { allow: true }, outgoing: { application_sid: outgoingApplicationSid } },
    },
    iat,
    exp: iat + ttlSeconds,
    iss: apiKeySid,
    sub: accountSid,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${unsigned}.${base64url(crypto.createHmac('sha256', apiKeySecret).update(unsigned).digest())}`;
}

module.exports = { expectedSignature, validSignature, accessToken };
