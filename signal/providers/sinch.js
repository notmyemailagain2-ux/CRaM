/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Sinch adapter. Team members talk through the browser (Sinch In-app Calling SDK,
// "sinch-rtc"), so calls go over Wi-Fi/internet; Sinch bridges them to the phone network.
//
// Outbound: the browser dials the number with a "cram_call_id" header. Sinch asks us (ICE)
//   what to do; we check it's a real CRaM call and connect it to the number with our caller ID.
// Inbound: a customer calls the Sinch number. Sinch asks us (ICE); we put the caller in a
//   private conference that plays ringing, and ring every team member in CRaM. Whoever clicks
//   Answer joins that conference from their browser. No answer → a short message, then hang up.
//
// Docs: developers.sinch.com/docs/voice (callbacks, SVAML, calls API) and
// developers.sinch.com/docs/in-app-calling/js (browser SDK, registration tokens).

const { basicAuth, verifyCallback, registrationToken } = require('./sinch-auth');

const env = (name, fallback) => (process.env[name] || fallback || '').trim();

function createSinch() {
  const key = env('SINCH_APPLICATION_KEY');
  const secret = env('SINCH_APPLICATION_SECRET');
  if (!key || !secret) {
    throw new Error('SIGNAL_PROVIDER=sinch needs SINCH_APPLICATION_KEY and SINCH_APPLICATION_SECRET in .env.');
  }
  const apiBase = env('SINCH_API_BASE', 'https://calling.api.sinch.com').replace(/\/+$/, '');
  const environmentHost = env('SINCH_ENVIRONMENT_HOST', 'ocra.api.sinch.com');
  const locale = env('SINCH_LOCALE', 'en-US');
  const missedMessage = env('SINCH_MISSED_MESSAGE', 'Sorry we missed your call. Our team will call you back as soon as possible. Goodbye.');
  const greeting = env('SINCH_GREETING'); // optional, spoken before ringing the team

  let core = null;
  const ringTimers = new Map(); // CRaM call id -> timeout
  const agentLegs = new Map();  // Sinch call id of a team member's browser leg -> CRaM call id

  const sdkUserId = (user) => `cram-${user.id}`;
  const userIdFromSdk = (value) => {
    const m = /^cram-(\d+)$/.exec(String(value || ''));
    return m ? Number(m[1]) : null;
  };
  const conferenceId = (callId) => `cram-call-${callId}`;

  async function sinchApi(method, path, body) {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: { authorization: basicAuth(key, secret), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Sinch ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  // Ends a call on Sinch's side. A call that's already gone is not an error.
  async function endSinchCall(sinchCallId, instructions) {
    if (!sinchCallId) return;
    try {
      await sinchApi('PATCH', `/calling/v1/calls/id/${encodeURIComponent(sinchCallId)}`, {
        ...(instructions ? { instructions } : {}),
        action: { name: 'hangup' },
      });
    } catch (err) {
      if (![404, 410, 422].includes(err.status)) throw err;
    }
  }

  function clearRing(callId) {
    clearTimeout(ringTimers.get(callId));
    ringTimers.delete(callId);
  }

  // Call headers arrive as [{key, value}]; older SDKs JSON-encode them into "custom".
  function headersOf(body) {
    const out = {};
    for (const h of Array.isArray(body.callHeaders) ? body.callHeaders : []) {
      if (h && typeof h.key === 'string') out[h.key] = String(h.value ?? '');
    }
    if (typeof body.custom === 'string' && body.custom.trim().startsWith('{')) {
      try {
        const custom = JSON.parse(body.custom);
        for (const [k, v] of Object.entries(custom)) if (!(k in out)) out[k] = String(v);
      } catch { /* not JSON: ignore */ }
    }
    return out;
  }

  const svamlHangup = () => ({ action: { name: 'hangup' } });

  // ---- Incoming Call Event: Sinch asks what to do with a new call ----
  function onIce(body) {
    const domain = String(body.domain || '').toLowerCase();
    const headers = headersOf(body);

    // From a team member's browser
    if (domain === 'mxp') {
      const callId = Number(headers.cram_call_id);
      const call = callId ? core.findCall({ callId }) : null;
      const callerUserId = userIdFromSdk(body.from) ?? userIdFromSdk(body.cli);
      if (!call || call.ended_at || !call.user_id || (callerUserId && callerUserId !== call.user_id)) {
        console.warn(`[signal] sinch: rejected browser call with unknown or mismatched CRaM call (${JSON.stringify(headers.cram_call_id)})`);
        return svamlHangup();
      }
      if (call.direction === 'outbound') {
        core.event({ type: 'call.started', callId: call.id, providerCallId: body.callid });
        return {
          action: {
            name: 'connectPstn',
            number: call.to_number,
            ...(core.config.fromNumber ? { cli: core.config.fromNumber } : {}),
            maxDuration: 14400,
            locale,
          },
        };
      }
      // Answering an inbound call: join the caller's conference.
      agentLegs.set(body.callid, call.id);
      clearRing(call.id);
      core.event({ type: 'call.answered', callId: call.id, userId: call.user_id });
      return { action: { name: 'connectConf', conferenceId: conferenceId(call.id) } };
    }

    // From the phone network: someone called the business number.
    const route = core.event({
      type: 'call.started',
      providerCallId: body.callid,
      direction: 'inbound',
      from: body.cli,
      to: body.to?.endpoint,
    });
    const call = core.findCall({ providerCallId: body.callid });
    if (!call) return svamlHangup();

    if (route?.action === 'ai' && route.transferTo) {
      core.event({ type: 'call.ai_summary', providerCallId: body.callid, summary: `Sent to the AI front desk (${route.transferTo}).`, resolved: true });
      const target = route.transferTo;
      return target.startsWith('sip:')
        ? { action: { name: 'connectSip', destination: { type: 'sip', endpoint: target.slice(4) }, cli: body.cli } }
        : { action: { name: 'connectPstn', number: target, cli: body.cli, locale } };
    }

    // Ring the team (after we've answered Sinch) and give up after the ring timeout.
    setImmediate(() => core.event({ type: 'call.ringing', providerCallId: body.callid }));
    const timer = setTimeout(() => {
      ringTimers.delete(call.id);
      const latest = core.findCall({ callId: call.id });
      if (!latest || latest.ended_at || latest.answered_at) return;
      endSinchCall(body.callid, [{ name: 'say', text: missedMessage, locale }])
        .catch((err) => console.error('[signal] sinch: could not end unanswered call:', err));
    }, core.config.ringTimeout * 1000);
    timer.unref?.();
    ringTimers.set(call.id, timer);

    return {
      instructions: greeting ? [{ name: 'say', text: greeting, locale }] : [],
      action: { name: 'connectConf', conferenceId: conferenceId(call.id), moh: 'ring' },
    };
  }

  // ---- Answered Call Event: the phone number we dialed picked up ----
  function onAce(body) {
    if (core.findCall({ providerCallId: body.callid })) {
      core.event({ type: 'call.answered', providerCallId: body.callid });
    }
    return { action: { name: 'continue' } };
  }

  // ---- Disconnected Call Event ----
  function onDice(body) {
    const agentCallId = agentLegs.get(body.callid);
    if (agentCallId) {
      // A team member left: hang up the customer too, so they aren't left alone on hold.
      agentLegs.delete(body.callid);
      const call = core.findCall({ callId: agentCallId });
      if (call && !call.ended_at) {
        endSinchCall(call.provider_call_id).catch((err) => console.error('[signal] sinch: hangup after agent left failed:', err));
      }
      return;
    }
    const call = core.findCall({ providerCallId: body.callid });
    if (!call) return;
    clearRing(call.id);
    const reasons = { BUSY: 'busy', NOANSWER: 'no-answer', FAILED: 'failed' };
    core.event({ type: 'call.ended', providerCallId: body.callid, reason: reasons[body.result] || 'completed' });
  }

  return {
    name: 'sinch',
    label: 'Sinch',
    capabilities: { outbound: true, inbound: true, recording: false, transcription: false, aiFrontDesk: true, softphone: true },
    csp: { 'connect-src': ['https://*.sinch.com', 'wss://*.sinch.com'] },

    init(coreApi) {
      core = coreApi;
      if (!core.config.fromNumber) console.warn('[signal] sinch: set SIGNAL_FROM_NUMBER to your Sinch number so customers see it as caller ID.');
      if (!core.config.publicUrl) console.warn('[signal] sinch: set SIGNAL_PUBLIC_URL, then set the app\'s callback URL in the Sinch dashboard to <SIGNAL_PUBLIC_URL>/hooks/signal/sinch.');
    },

    clientConfig(user) {
      return { sdk: 'sinch', applicationKey: key, environmentHost, userId: sdkUserId(user), cli: core.config.fromNumber };
    },

    clientToken(user) {
      return registrationToken({ key, secret, userId: sdkUserId(user) });
    },

    // The browser places the call; Sinch then sends us an ICE carrying this call id.
    async placeCall({ callId, to }) {
      return { providerCallId: null, client: { action: 'dial', to, headers: { cram_call_id: String(callId) } } };
    },

    // The browser joins the caller's conference; Sinch then sends us an ICE for that leg.
    async answer({ call }) {
      clearRing(call.id);
      return { client: { action: 'join', conferenceId: conferenceId(call.id), headers: { cram_call_id: String(call.id) } } };
    },

    async hangup({ call }) {
      clearRing(call.id);
      await endSinchCall(call.provider_call_id);
      // Don't wait for Sinch's disconnect event to update the team's screens.
      core.event({ type: 'call.ended', callId: call.id, reason: 'completed' });
    },

    async sendDigits() { /* sent by the browser softphone */ },

    async handleWebhook(req, res) {
      const ok = verifyCallback({
        key,
        secret,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        headers: req.headers,
        rawBody: req.rawBody,
      });
      if (!ok) {
        console.warn(`[security] rejected Sinch callback with a missing or invalid signature ip=${req.ip}`);
        return res.status(401).json({ error: 'Invalid signature.' });
      }
      let body;
      try {
        body = JSON.parse(req.rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON.' });
      }
      const event = String(body.event || '').toLowerCase();
      let reply = {};
      if (event === 'ice') reply = onIce(body);
      else if (event === 'ace') reply = onAce(body);
      else if (event === 'dice') onDice(body);
      // pie / notify: nothing to do yet
      res.type('application/json').send(JSON.stringify(reply));
    },

    shutdown() {
      for (const timer of ringTimers.values()) clearTimeout(timer);
      ringTimers.clear();
    },
  };
}

module.exports = { createSinch };
