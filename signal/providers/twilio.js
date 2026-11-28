/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Twilio adapter. Team members talk through the browser (Twilio Voice JavaScript SDK),
// over Wi-Fi/internet; Twilio bridges calls to the phone network.
//
// Outbound: the browser connects with To + cramCallId. Twilio asks our webhook (TwiML App
//   Voice URL) what to do; we check it's a real CRaM call and <Dial> the number with our caller ID.
// Inbound: a customer calls the Twilio number. Twilio asks our webhook (number Voice URL); we
//   <Dial> the browsers of every team member who has the phone open and is free. They all ring;
//   the first to click Answer in CRaM gets the call. No answer → voicemail (<Record>, transcribed).
//
// One webhook URL handles everything: /hooks/signal/twilio?step=<step>. Every request must
// carry a valid X-Twilio-Signature (signed with the account's Auth Token).

const { toE164 } = require('../phone-number');
const { validSignature, accessToken } = require('./twilio-auth');

const env = (name, fallback = '') => (process.env[name] || fallback).trim();
const xml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const twiml = (inner = '') => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
const MAX_RING_CLIENTS = 10; // Twilio's limit for nouns in one <Dial>
const FINAL_STATUSES = { completed: 'completed', busy: 'busy', 'no-answer': 'no-answer', failed: 'failed', canceled: 'canceled' };

function createTwilio() {
  const accountSid = env('TWILIO_ACCOUNT_SID');
  const authToken = env('TWILIO_AUTH_TOKEN');
  const apiKeySid = env('TWILIO_API_KEY_SID');
  const apiKeySecret = env('TWILIO_API_KEY_SECRET');
  const twimlAppSid = env('TWILIO_TWIML_APP_SID');
  const missing = Object.entries({ TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: authToken, TWILIO_API_KEY_SID: apiKeySid, TWILIO_API_KEY_SECRET: apiKeySecret, TWILIO_TWIML_APP_SID: twimlAppSid })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`SIGNAL_PROVIDER=twilio needs ${missing.join(', ')} in .env.`);

  const apiBase = env('TWILIO_API_BASE', 'https://api.twilio.com').replace(/\/+$/, '');
  const greeting = env('TWILIO_GREETING');
  const voicemailPrompt = env('TWILIO_VOICEMAIL_PROMPT', 'Sorry we missed your call. Please leave a message after the tone, and we will call you back.');
  const say = (text) => (text ? `<Say>${xml(text)}</Say>` : '');

  let core = null;
  const identityOf = (userId) => `cram-${userId}`;
  const userIdFromClient = (value) => {
    const m = /^client:cram-(\d+)$/.exec(String(value || ''));
    return m ? Number(m[1]) : null;
  };
  const restAuth = `Basic ${Buffer.from(`${apiKeySid}:${apiKeySecret}`).toString('base64')}`;

  // The address Twilio used to reach us, needed to check its signature.
  function requestUrl(req) {
    const base = core.config.publicUrl || `${req.protocol}://${req.get('host')}`;
    return base + req.originalUrl;
  }
  function hookUrl(req, step, callId) {
    const base = core.config.publicUrl || `${req.protocol}://${req.get('host')}`;
    return `${base}/hooks/signal/twilio?step=${step}${callId ? `&callId=${callId}` : ''}`;
  }

  async function endTwilioCall(callSid) {
    if (!callSid) return;
    const res = await fetch(`${apiBase}/2010-04-01/Accounts/${accountSid}/Calls/${encodeURIComponent(callSid)}.json`, {
      method: 'POST',
      headers: { authorization: restAuth, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Status=completed',
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Twilio hangup failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
    }
  }

  function voicemailTwiml(req, callId) {
    return twiml(`${say(voicemailPrompt)}<Record maxLength="120" timeout="5" playBeep="true" `
      + `action="${xml(hookUrl(req, 'voicemail-done', callId))}" `
      + `recordingStatusCallback="${xml(hookUrl(req, 'recording', callId))}" recordingStatusCallbackEvent="completed" `
      + `transcribe="true" transcribeCallback="${xml(hookUrl(req, 'transcription', callId))}"/>`);
  }

  // ---- step=voice: a new call (from a browser, or from the phone network) ----
  function onVoice(req, p) {
    const fromUser = userIdFromClient(p.From);

    if (fromUser) {
      // Outbound from a team member's browser.
      const callId = Number(p.cramCallId);
      const call = callId ? core.findCall({ callId }) : null;
      const to = toE164(p.To);
      if (!call || call.ended_at || call.direction !== 'outbound' || call.user_id !== fromUser || call.to_number !== to) {
        console.warn(`[signal] twilio: rejected browser call that doesn't match a CRaM call (${JSON.stringify(p.cramCallId)})`);
        return twiml('<Reject/>');
      }
      core.event({ type: 'call.started', callId: call.id, providerCallId: p.CallSid });
      const callerId = core.config.fromNumber ? ` callerId="${xml(core.config.fromNumber)}"` : '';
      return twiml(`<Dial${callerId} answerOnBridge="true" timeLimit="14400" action="${xml(hookUrl(req, 'dial-result', call.id))}">`
        + `<Number statusCallbackEvent="answered" statusCallback="${xml(hookUrl(req, 'answered', call.id))}">${xml(to)}</Number></Dial>`);
    }

    // Inbound: someone called the business number.
    const route = core.event({ type: 'call.started', providerCallId: p.CallSid, direction: 'inbound', from: p.From, to: p.To });
    const call = core.findCall({ providerCallId: p.CallSid });
    if (!call) return twiml('<Hangup/>');

    if (route?.action === 'ai' && route.transferTo) {
      core.event({ type: 'call.ai_summary', callId: call.id, summary: `Sent to the AI front desk (${route.transferTo}).`, resolved: true });
      const target = route.transferTo;
      const noun = target.startsWith('sip:') ? `<Sip>${xml(target)}</Sip>` : `<Number>${xml(target)}</Number>`;
      return twiml(`<Dial callerId="${xml(p.From)}">${noun}</Dial>`);
    }

    const team = core.availableUserIds().slice(0, MAX_RING_CLIENTS);
    if (!team.length) return voicemailTwiml(req, call.id); // nobody has the phone open
    core.event({ type: 'call.ringing', callId: call.id });
    const clients = team.map((id) => `<Client statusCallbackEvent="answered" statusCallback="${xml(hookUrl(req, 'answered', call.id))}">`
      + `<Identity>${identityOf(id)}</Identity><Parameter name="cramCallId" value="${call.id}"/></Client>`).join('');
    return twiml(`${say(greeting)}<Dial timeout="${core.config.ringTimeout}" action="${xml(hookUrl(req, 'dial-result', call.id))}">${clients}</Dial>`);
  }

  // ---- step=dial-result: the <Dial> finished ----
  function onDialResult(req, p, callId) {
    const call = core.findCall({ callId });
    if (!call) return twiml('<Hangup/>');
    if (call.direction === 'outbound') {
      core.event({ type: 'call.ended', callId, reason: FINAL_STATUSES[p.DialCallStatus] || 'completed' });
      return twiml('<Hangup/>');
    }
    if (p.DialCallStatus === 'completed' || p.DialCallStatus === 'answered') return twiml('<Hangup/>');
    return voicemailTwiml(req, callId); // nobody answered
  }

  return {
    name: 'twilio',
    label: 'Twilio',
    capabilities: { outbound: true, inbound: true, recording: false, transcription: true, aiFrontDesk: true, softphone: true },
    csp: {
      'connect-src': ['https://*.twilio.com', 'wss://*.twilio.com'],
      'media-src': ['https://sdk.twilio.com'], // the SDK's call sounds
    },

    init(coreApi) {
      core = coreApi;
      if (!core.config.fromNumber) console.warn('[signal] twilio: set SIGNAL_FROM_NUMBER to your Twilio number so customers see it as caller ID.');
      if (!core.config.publicUrl) console.warn('[signal] twilio: set SIGNAL_PUBLIC_URL so webhook signatures are checked against your public address.');
    },

    clientConfig(user) {
      return { sdk: 'twilio', identity: identityOf(user.id) };
    },

    clientToken(user) {
      return accessToken({ accountSid, apiKeySid, apiKeySecret, identity: identityOf(user.id), outgoingApplicationSid: twimlAppSid });
    },

    async placeCall({ callId, to }) {
      return { providerCallId: null, client: { action: 'dial', to, headers: { cramCallId: String(callId) } } };
    },

    async answer({ call }) {
      return { client: { action: 'accept', callId: String(call.id) } };
    },

    async hangup({ call }) {
      await endTwilioCall(call.provider_call_id);
      core.event({ type: 'call.ended', callId: call.id, reason: 'completed' });
    },

    async sendDigits() { /* sent by the browser softphone */ },

    // Voicemail audio, fetched with our credentials. Only Twilio recording URLs are allowed.
    async fetchMedia(url) {
      const parsed = new URL(url);
      if (parsed.origin !== new URL(apiBase).origin || !parsed.pathname.includes('/Recordings/')) {
        throw new Error('Refusing to fetch a non-Twilio recording URL.');
      }
      if (!/\.(mp3|wav)$/.test(parsed.pathname)) parsed.pathname += '.mp3';
      return fetch(parsed, { headers: { authorization: restAuth } });
    },

    async handleWebhook(req, res) {
      const params = Object.fromEntries(new URLSearchParams(req.rawBody.toString('utf8')));
      if (!validSignature(authToken, requestUrl(req), params, req.get('x-twilio-signature'))) {
        console.warn(`[security] rejected Twilio webhook with a missing or invalid signature ip=${req.ip}`);
        return res.status(403).type('text').send('Invalid signature.');
      }
      if (params.AccountSid && params.AccountSid !== accountSid) return res.status(403).type('text').send('Wrong account.');

      const step = String(req.query.step || '');
      const callId = Number(req.query.callId) || null;
      let reply = twiml();
      switch (step) {
        case 'voice':
          reply = onVoice(req, params);
          break;
        case 'dial-result':
          reply = onDialResult(req, params, callId);
          break;
        case 'answered': {
          const userId = userIdFromClient(params.To);
          if (callId) core.event({ type: 'call.answered', callId, ...(userId ? { userId } : {}) });
          break;
        }
        case 'voicemail-done':
          reply = twiml(`${say('Thank you. Goodbye.')}<Hangup/>`);
          break;
        case 'recording':
          if (callId && params.RecordingUrl && Number(params.RecordingDuration) >= 1) {
            core.event({ type: 'call.voicemail', callId, url: params.RecordingUrl, duration: Number(params.RecordingDuration) });
          }
          break;
        case 'transcription':
          if (callId && params.TranscriptionStatus === 'completed' && params.TranscriptionText) {
            core.event({ type: 'call.transcript', callId, transcript: params.TranscriptionText });
          }
          break;
        case 'status': // call status callback (number and TwiML App)
          if (FINAL_STATUSES[params.CallStatus] && params.CallSid) {
            core.event({ type: 'call.ended', providerCallId: params.CallSid, reason: FINAL_STATUSES[params.CallStatus] });
          }
          break;
        default:
          return res.status(404).type('text').send('Unknown step.');
      }
      res.type('text/xml').send(reply);
    },
  };
}

module.exports = { createTwilio };
