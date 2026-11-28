/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Simulator provider: behaves like a real phone carrier (calls ring, connect,
// go to voicemail, get handled by an AI front desk) without placing real calls.
// Used for development and for trying the system before a carrier is chosen.

const crypto = require('crypto');

const RING_SECONDS = Number(process.env.SIGNAL_RING_TIMEOUT) || 25;

const SAMPLE_REQUESTS = [
  { summary: 'Asked for business hours. Answered by the AI front desk.', resolved: true },
  { summary: 'Asked for the status of an open order. AI front desk read back the latest update.', resolved: true },
  { summary: 'Wants to discuss renewing their contract and asked for a person.', resolved: false },
  { summary: 'Has a billing question the AI front desk could not answer.', resolved: false },
];

const SAMPLE_VOICEMAILS = [
  'Hi, just following up on the proposal you sent over last week. Give me a call back when you have a minute.',
  'Hello, this is about our upcoming delivery. We need to change the date. Please call me back.',
  'Hey, quick question about our invoice. Nothing urgent, call me when you can.',
];

const pick = (list) => list[crypto.randomInt(list.length)];
const newId = () => `sim_${crypto.randomBytes(8).toString('hex')}`;

function createSimulator() {
  let core = null;
  const timers = new Map(); // providerCallId -> timeout handles

  function later(providerCallId, ms, fn) {
    const handle = setTimeout(() => {
      timers.get(providerCallId)?.delete(handle);
      fn();
    }, ms);
    handle.unref?.();
    if (!timers.has(providerCallId)) timers.set(providerCallId, new Set());
    timers.get(providerCallId).add(handle);
  }

  function cancel(providerCallId) {
    for (const handle of timers.get(providerCallId) || []) clearTimeout(handle);
    timers.delete(providerCallId);
  }

  // Unanswered inbound call: after the ring timeout, the caller leaves a voicemail.
  function ringTeam(providerCallId) {
    core.event({ type: 'call.ringing', providerCallId });
    later(providerCallId, RING_SECONDS * 1000, () => {
      core.event({ type: 'call.voicemail', providerCallId, transcript: pick(SAMPLE_VOICEMAILS), duration: 20 + crypto.randomInt(40) });
      core.event({ type: 'call.ended', providerCallId });
      cancel(providerCallId);
    });
  }

  return {
    name: 'simulator',
    label: 'Simulator (no real calls)',
    capabilities: { outbound: true, inbound: true, recording: false, transcription: true, aiFrontDesk: true, simulate: true },

    init(coreApi) { core = coreApi; },

    async placeCall() {
      const providerCallId = newId();
      // The other side picks up after a couple of seconds.
      later(providerCallId, 2000, () => core.event({ type: 'call.answered', providerCallId }));
      return { providerCallId };
    },

    async answer({ call, user }) {
      cancel(call.provider_call_id);
      core.event({ type: 'call.answered', providerCallId: call.provider_call_id, userId: user.id });
    },

    async hangup({ call }) {
      cancel(call.provider_call_id);
      core.event({ type: 'call.ended', providerCallId: call.provider_call_id });
    },

    async sendDigits() { /* nothing to send in the simulator */ },

    async handleWebhook(req, res) {
      res.status(404).json({ error: 'The simulator does not receive webhooks.' });
    },

    // Simulator-only: pretend someone called the business number.
    // scenario: 'ring' (rings the team), 'ai' (AI front desk answers first; it either
    // resolves the call or hands it to the team), 'voicemail' (straight to voicemail).
    simulateInbound({ from, to, scenario = 'ring' }) {
      const providerCallId = newId();
      const route = core.event({ type: 'call.started', providerCallId, direction: 'inbound', from, to });

      if (scenario === 'voicemail') {
        later(providerCallId, 500, () => {
          core.event({ type: 'call.voicemail', providerCallId, transcript: pick(SAMPLE_VOICEMAILS), duration: 25 });
          core.event({ type: 'call.ended', providerCallId });
        });
      } else if (scenario === 'ai' || route.action === 'ai') {
        // AI front desk talks to the caller first.
        const outcome = scenario === 'ai' ? pick(SAMPLE_REQUESTS) : SAMPLE_REQUESTS[2];
        later(providerCallId, 3000, () => {
          core.event({ type: 'call.ai_summary', providerCallId, summary: outcome.summary, resolved: outcome.resolved });
          if (outcome.resolved) core.event({ type: 'call.ended', providerCallId });
          else ringTeam(providerCallId);
        });
      } else {
        ringTeam(providerCallId);
      }
      return { providerCallId };
    },

    shutdown() {
      for (const id of [...timers.keys()]) cancel(id);
    },
  };
}

module.exports = { createSimulator };
