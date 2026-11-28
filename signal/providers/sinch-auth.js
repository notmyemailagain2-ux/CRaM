/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Sinch request signing and browser registration tokens.
// Specs: developers.sinch.com/docs/voice/api-reference/authentication (signed requests,
// callback signed requests) and /docs/in-app-calling/js/application-authentication.
// Checked against Sinch's published test vectors in sinch-auth.test.js.

const crypto = require('crypto');

const md5Base64 = (body) => (body && body.length ? crypto.createHash('md5').update(body).digest('base64') : '');
const hmacBase64 = (secretB64, text) => crypto.createHmac('sha256', Buffer.from(secretB64, 'base64')).update(text, 'utf8').digest('base64');
const base64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function stringToSign({ method, body, contentType, timestamp, path }) {
  return [method.toUpperCase(), md5Base64(body), contentType || '', `x-timestamp:${timestamp}`, path].join('\n');
}

// Signature for a request (both directions use the same scheme).
function sign(secret, req) {
  return hmacBase64(secret, stringToSign(req));
}

// Our REST calls to Sinch use Basic auth (officially supported, sent over HTTPS).
// Note: Sinch's published signed-REST example is internally inconsistent (its signature
// doesn't match its own string-to-sign), while the callback example verifies exactly.
const basicAuth = (key, secret) => `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`;

// Verifies a callback from Sinch. Returns true only for a valid, fresh signature
// made with our application key.
function verifyCallback({ key, secret, method, path, headers, rawBody, maxSkewMs = 10 * 60 * 1000 }) {
  const auth = String(headers.authorization || '');
  const match = /^application\s+([^:\s]+):(\S+)$/i.exec(auth);
  const timestamp = headers['x-timestamp'];
  if (!match || !timestamp || match[1] !== key) return false;
  const sentAt = Date.parse(timestamp);
  if (maxSkewMs && (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > maxSkewMs)) return false;
  const expected = Buffer.from(sign(secret, { method, body: rawBody, contentType: headers['content-type'], timestamp, path }));
  const given = Buffer.from(match[2]);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// JWT the browser SDK (sinch-rtc) uses to register a user with Sinch.
function registrationToken({ key, secret, userId, now = new Date(), ttlSeconds = 600, nonce = crypto.randomUUID() }) {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '');
  const signingKey = crypto.createHmac('sha256', Buffer.from(secret, 'base64')).update(day, 'utf8').digest();
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: 'HS256', kid: `hkdfv1-${day}` };
  // Keys in sorted order, matching Sinch's reference implementation byte for byte.
  const payload = {
    exp: iat + ttlSeconds,
    iat,
    iss: `//rtc.sinch.com/applications/${key}`,
    nonce,
    sub: `//rtc.sinch.com/applications/${key}/users/${userId}`,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${unsigned}.${base64url(crypto.createHmac('sha256', signingKey).update(unsigned).digest())}`;
}

module.exports = { sign, basicAuth, verifyCallback, registrationToken, md5Base64 };
