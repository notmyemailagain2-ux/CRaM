/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// CRaM phone system: stores calls, matches callers to CRM records, logs every call
// as a CRM activity, pushes live call updates to signed-in team members, and talks
// to whichever phone carrier is configured (see providers/README.md).

const fs = require('fs');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { toE164, matchKey } = require('./phone-number');
const { loadProvider } = require('./providers');

const ACTIVE_STATUSES = ['ringing', 'in-progress'];
const FILTERS = {
  all: '1=1',
  inbound: "c.direction = 'inbound'",
  outbound: "c.direction = 'outbound'",
  missed: "c.status IN ('missed', 'voicemail')",
  voicemail: "c.status = 'voicemail'",
  ai: "c.handled_by = 'ai' OR c.ai_summary IS NOT NULL",
};
const SSE_HEARTBEAT_MS = 25000;
const SSE_MAX_AGE_MS = 60 * 60 * 1000; // browsers reconnect, which re-checks the sign-in

const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const sqlToMs = (value) => (value ? Date.parse(`${value.replace(' ', 'T')}Z`) : NaN);

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function formatNumber(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 || 'unknown number');
}

function createSignal({ db }) {
  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------
  const legacy = Object.keys(process.env).filter((k) => k.startsWith('TELEPHONY_'));
  if (legacy.length) console.warn(`[signal] ignoring ${legacy.join(', ')}: these settings are now named SIGNAL_… (rename them in .env).`);

  const config = Object.freeze({
    fromNumber: toE164(process.env.SIGNAL_FROM_NUMBER) || null,
    publicUrl: (process.env.SIGNAL_PUBLIC_URL || '').replace(/\/+$/, '') || null,
    aiFrontDesk: /^(on|true|1|yes)$/i.test(process.env.SIGNAL_AI_FRONT_DESK || ''),
    aiTransferTo: process.env.SIGNAL_AI_TRANSFER_TO || null,
    ringTimeout: Number(process.env.SIGNAL_RING_TIMEOUT) || 25,
    logActivities: !/^(off|false|0|no)$/i.test(process.env.SIGNAL_LOG_ACTIVITIES || ''),
  });

  // -------------------------------------------------------------------------
  // Database
  // -------------------------------------------------------------------------
  db.exec(`
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      provider_call_id TEXT,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      from_number TEXT,
      to_number TEXT,
      status TEXT NOT NULL DEFAULT 'ringing',
      handled_by TEXT,
      user_id INTEGER,
      customer_id INTEGER,
      lead_id INTEGER,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      answered_at DATETIME,
      ended_at DATETIME,
      duration INTEGER NOT NULL DEFAULT 0,
      ai_summary TEXT,
      ai_resolved INTEGER NOT NULL DEFAULT 0,
      recording_url TEXT,
      voicemail_url TEXT,
      voicemail_read INTEGER NOT NULL DEFAULT 0,
      transcript TEXT,
      notes TEXT,
      activity_id INTEGER,
      FOREIGN KEY (user_id) REFERENCES users (id),
      FOREIGN KEY (customer_id) REFERENCES customers (id),
      FOREIGN KEY (lead_id) REFERENCES leads (id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_provider_id ON calls (provider, provider_call_id);
    CREATE INDEX IF NOT EXISTS idx_calls_started ON calls (started_at);
    CREATE INDEX IF NOT EXISTS idx_calls_status ON calls (status);
  `);

  const CALL_VIEW = `
    SELECT c.*, u.name AS user_name, cu.company_name, l.contact_name
      FROM calls c
      LEFT JOIN users u ON c.user_id = u.id
      LEFT JOIN customers cu ON c.customer_id = cu.id
      LEFT JOIN leads l ON c.lead_id = l.id`;

  const getCall = (id) => db.prepare(`${CALL_VIEW} WHERE c.id = ?`).get(id);
  const findRow = ({ callId, providerCallId }) => {
    if (callId) {
      const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(callId);
      if (row) {
        // A call CRaM created (e.g. dialed from the browser) gets the carrier's id on first event.
        if (providerCallId && !row.provider_call_id) {
          db.prepare('UPDATE calls SET provider_call_id = ? WHERE id = ?').run(providerCallId, row.id);
          row.provider_call_id = providerCallId;
        }
        return row;
      }
    }
    if (providerCallId) {
      return db.prepare('SELECT * FROM calls WHERE provider = ? AND provider_call_id = ?').get(provider.name, providerCallId);
    }
    return undefined;
  };
  const setFields = (id, fields) => {
    const cols = Object.keys(fields);
    if (!cols.length) return;
    db.prepare(`UPDATE calls SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), id);
  };

  // -------------------------------------------------------------------------
  // Match a phone number to a CRM lead (preferred, it names a person) or customer.
  // -------------------------------------------------------------------------
  function lookupNumber(number) {
    const key = matchKey(number);
    if (!key) return { customer_id: null, lead_id: null };
    const lead = db.prepare('SELECT id, customer_id, phone FROM leads WHERE phone IS NOT NULL ORDER BY updated_at DESC').all()
      .find((r) => matchKey(r.phone) === key);
    if (lead) return { customer_id: lead.customer_id || null, lead_id: lead.id };
    const customer = db.prepare('SELECT id, phone FROM customers WHERE phone IS NOT NULL ORDER BY updated_at DESC').all()
      .find((r) => matchKey(r.phone) === key);
    return { customer_id: customer ? customer.id : null, lead_id: null };
  }

  function callerLabel(call) {
    const number = formatNumber(call.direction === 'inbound' ? call.from_number : call.to_number);
    if (call.contact_name && call.company_name) return `${call.contact_name} (${call.company_name})`;
    return call.contact_name || call.company_name || number;
  }

  // -------------------------------------------------------------------------
  // CRM activity log: one "Call" activity per finished call.
  // -------------------------------------------------------------------------
  function activityText(call) {
    const who = callerLabel(call);
    const inbound = call.direction === 'inbound';
    let subject;
    switch (call.status) {
      case 'completed': subject = `${inbound ? 'Inbound call from' : 'Outbound call to'} ${who} · ${formatDuration(call.duration)}`; break;
      case 'voicemail': subject = `Voicemail from ${who}`; break;
      case 'ai-resolved': subject = `AI front desk handled call from ${who}`; break;
      case 'missed': subject = `Missed call from ${who}`; break;
      default: subject = `${inbound ? 'Inbound call from' : 'Outbound call to'} ${who} · not connected`;
    }
    const lines = [
      `Number: ${formatNumber(inbound ? call.from_number : call.to_number)}`,
      call.user_name ? `Team member: ${call.user_name}` : null,
      call.ai_summary ? `\nAI front desk summary:\n${call.ai_summary}` : null,
      call.notes ? `\nNotes:\n${call.notes}` : null,
      call.transcript ? `\n${call.status === 'voicemail' ? 'Voicemail' : 'Transcript'}:\n${call.transcript}` : null,
      call.recording_url ? `\nRecording: ${call.recording_url}` : null,
    ].filter(Boolean);
    return { subject: subject.slice(0, 200), description: lines.join('\n').slice(0, 5000) };
  }

  function syncActivity(id) {
    if (!config.logActivities) return;
    const call = getCall(id);
    if (!call || !call.ended_at) return;
    const { subject, description } = activityText(call);
    if (call.activity_id && db.prepare('SELECT 1 FROM activities WHERE id = ?').get(call.activity_id)) {
      db.prepare('UPDATE activities SET subject = ?, description = ?, customer_id = ?, lead_id = ? WHERE id = ?')
        .run(subject, description, call.customer_id, call.lead_id, call.activity_id);
      return;
    }
    if (call.activity_id) return; // someone deleted the activity in the CRM; respect that
    const activityId = Number(db.prepare(`
      INSERT INTO activities (customer_id, lead_id, user_id, type, subject, description, date_time)
      VALUES (?, ?, ?, 'Call', ?, ?, ?)`)
      .run(call.customer_id, call.lead_id, call.user_id, subject, description, call.started_at).lastInsertRowid);
    setFields(id, { activity_id: activityId });
  }

  // -------------------------------------------------------------------------
  // Live updates to signed-in team members (Server-Sent Events)
  // -------------------------------------------------------------------------
  const clients = new Set();

  function broadcast(type, data, onlyUserId) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) {
      if (onlyUserId && client.userId !== onlyUserId) continue;
      client.res.write(payload);
    }
  }
  const publish = (id) => {
    const call = getCall(id);
    if (call) broadcast('call', call);
    return call;
  };

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      const user = db.prepare('SELECT active, token_version FROM users WHERE id = ?').get(client.userId);
      if (!user || !user.active || user.token_version !== client.tokenVersion || Date.now() - client.since > SSE_MAX_AGE_MS) {
        client.res.end();
        clients.delete(client);
      } else {
        client.res.write(': ping\n\n');
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();

  // -------------------------------------------------------------------------
  // Call events from the provider
  // -------------------------------------------------------------------------
  const handlers = {
    'call.started'(evt) {
      let row = findRow(evt);
      if (!row) {
        const direction = evt.direction === 'outbound' ? 'outbound' : 'inbound';
        const from = toE164(evt.from) || evt.from || null;
        const to = toE164(evt.to) || evt.to || null;
        const match = lookupNumber(direction === 'inbound' ? from : to);
        const id = Number(db.prepare(`
          INSERT INTO calls (provider, provider_call_id, direction, from_number, to_number, status, user_id, customer_id, lead_id)
          VALUES (?, ?, ?, ?, ?, 'ringing', ?, ?, ?)`)
          .run(provider.name, evt.providerCallId || null, direction, from, to, evt.userId || null, match.customer_id, match.lead_id)
          .lastInsertRowid);
        row = { id, direction };
      }
      publish(row.id);
      if (row.direction === 'inbound' && config.aiFrontDesk) return { action: 'ai', transferTo: config.aiTransferTo };
      return { action: 'ring' };
    },

    'call.ringing'(evt) {
      const row = findRow(evt);
      if (!row || row.ended_at) return;
      setFields(row.id, { status: 'ringing' });
      const call = getCall(row.id);
      if (call.direction === 'inbound') broadcast('incoming', call);
    },

    'call.answered'(evt) {
      const row = findRow(evt);
      if (!row || row.ended_at) return;
      setFields(row.id, {
        status: 'in-progress',
        answered_at: row.answered_at || sqlNow(),
        user_id: evt.userId || row.user_id || null,
        handled_by: 'agent',
      });
      publish(row.id);
    },

    'call.ai_summary'(evt) {
      const row = findRow(evt);
      if (!row) return;
      setFields(row.id, {
        ai_summary: String(evt.summary || '').slice(0, 2000) || null,
        ai_resolved: evt.resolved ? 1 : 0,
        handled_by: row.handled_by || 'ai',
      });
      publish(row.id);
      syncActivity(row.id);
    },

    'call.voicemail'(evt) {
      const row = findRow(evt);
      if (!row) return;
      setFields(row.id, {
        status: 'voicemail',
        handled_by: 'voicemail',
        voicemail_url: evt.url || null,
        transcript: evt.transcript ? String(evt.transcript).slice(0, 4000) : row.transcript,
        duration: Number.isFinite(evt.duration) ? Math.round(evt.duration) : row.duration,
      });
      broadcast('voicemail', getCall(row.id));
      syncActivity(row.id);
    },

    'call.recording'(evt) {
      const row = findRow(evt);
      if (!row || !evt.url) return;
      setFields(row.id, { recording_url: evt.url });
      publish(row.id);
      syncActivity(row.id);
    },

    'call.transcript'(evt) {
      const row = findRow(evt);
      if (!row || !evt.transcript) return;
      setFields(row.id, { transcript: String(evt.transcript).slice(0, 4000) });
      publish(row.id);
      syncActivity(row.id);
    },

    'call.ended'(evt) {
      const row = findRow(evt);
      if (!row || row.ended_at) return;
      const endedAt = sqlNow();
      let status;
      let duration = row.duration;
      if (row.status === 'voicemail') status = 'voicemail';
      else if (row.answered_at) {
        status = 'completed';
        duration = Math.round((sqlToMs(endedAt) - sqlToMs(row.answered_at)) / 1000);
      } else if (row.ai_resolved) status = 'ai-resolved';
      else if (row.direction === 'inbound') status = 'missed';
      else status = 'failed';
      setFields(row.id, { status, ended_at: endedAt, duration: Math.max(0, duration || 0) });
      syncActivity(row.id);
      publish(row.id);
    },
  };

  const core = {
    config,
    findCall: findRow,
    // Team members with the phone open right now and not already on a call.
    availableUserIds() {
      const busy = new Set(db.prepare('SELECT user_id FROM calls WHERE ended_at IS NULL AND user_id IS NOT NULL').all().map((r) => r.user_id));
      return [...new Set([...clients].map((c) => c.userId))].filter((id) => !busy.has(id));
    },
    event(evt) {
      const handler = evt && handlers[evt.type];
      if (!handler) {
        console.warn(`[signal] ignored unknown event ${JSON.stringify(evt?.type)}`);
        return undefined;
      }
      try {
        return handler(evt);
      } catch (err) {
        console.error(`[signal] failed to process ${evt.type}:`, err);
        return evt.type === 'call.started' ? { action: 'ring' } : undefined;
      }
    },
  };

  const provider = loadProvider();
  provider.init(core);
  console.log(`[signal] provider: ${provider.label}${config.fromNumber ? `, business number ${config.fromNumber}` : ''}`);

  // Calls left "ringing" or "in progress" by a restart can never finish: close them out.
  for (const row of db.prepare(`SELECT id FROM calls WHERE ended_at IS NULL`).all()) {
    core.event({ type: 'call.ended', callId: row.id, reason: 'canceled' });
  }

  // -------------------------------------------------------------------------
  // Carrier webhooks: public (carriers can't sign in), so adapters verify signatures.
  // Mounted before the JSON parser so adapters get the raw body for verification.
  // -------------------------------------------------------------------------
  function mountWebhooks(app) {
    const webhookLimiter = rateLimit({ windowMs: 60 * 1000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false });
    app.post('/hooks/signal/:provider', webhookLimiter, express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
      if (req.params.provider !== provider.name) return res.status(404).json({ error: 'Unknown provider.' });
      req.rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      try {
        await provider.handleWebhook(req, res);
      } catch (err) {
        console.error(`[signal] webhook from ${provider.name} failed:`, err);
        if (!res.headersSent) res.status(500).json({ error: 'Webhook failed.' });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Phone app API (team members, signed in to CRaM)
  // -------------------------------------------------------------------------
  function mountApi(app, { authenticate, requireAdmin, route, ValidationError }) {
    const r = express.Router();
    r.use(authenticate);

    const loadCall = (req) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) throw new ValidationError('Invalid call id.');
      return getCall(id);
    };
    const conflict = (res, message) => res.status(409).json({ error: message });
    const carrierError = (res, err, action) => {
      console.error(`[signal] ${provider.name} could not ${action}:`, err);
      res.status(502).json({ error: `The phone provider could not ${action}. Please try again.` });
    };

    r.get('/config', (req, res) => {
      res.json({
        provider: provider.name,
        providerLabel: provider.label,
        capabilities: provider.capabilities,
        businessNumber: config.fromNumber,
        aiFrontDesk: config.aiFrontDesk,
        isAdmin: req.user.role === 'admin',
        user: { id: req.user.id, name: req.user.name },
        client: provider.clientConfig ? provider.clientConfig(req.user) : null,
      });
    });

    r.get('/events', (req, res) => {
      res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      res.write('retry: 5000\n\n');
      const client = { res, userId: req.user.id, tokenVersion: req.user.token_version, since: Date.now() };
      clients.add(client);
      req.on('close', () => clients.delete(client));
    });

    r.get('/calls', (req, res) => {
      const filter = FILTERS[req.query.filter] || FILTERS.all;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
      const params = [];
      let sql = `${CALL_VIEW} WHERE (${filter})`;
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      if (search) {
        const like = `%${search}%`;
        const digits = search.replace(/\D/g, '');
        sql += ' AND (cu.company_name LIKE ? OR l.contact_name LIKE ? OR u.name LIKE ?';
        params.push(like, like, like);
        if (digits.length >= 3) {
          sql += ' OR c.from_number LIKE ? OR c.to_number LIKE ?';
          params.push(`%${digits}%`, `%${digits}%`);
        }
        sql += ')';
      }
      sql += ' ORDER BY c.started_at DESC, c.id DESC LIMIT ?';
      params.push(limit);
      res.json(db.prepare(sql).all(...params));
    });

    // What the phone app needs after a page reload: my live call and calls ringing now.
    r.get('/calls/active', (req, res) => {
      res.json(db.prepare(`${CALL_VIEW}
        WHERE c.ended_at IS NULL AND (c.user_id = ? OR (c.direction = 'inbound' AND c.status = 'ringing' AND c.user_id IS NULL))
        ORDER BY c.started_at DESC`).all(req.user.id));
    });

    r.get('/stats', (req, res) => {
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 1, 1), 90);
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
      const row = db.prepare(`
        SELECT
          SUM(direction = 'inbound') AS inbound,
          SUM(direction = 'outbound') AS outbound,
          SUM(direction = 'inbound' AND answered_at IS NOT NULL) AS answered,
          SUM(status = 'missed') AS missed,
          SUM(status = 'voicemail') AS voicemail,
          SUM(status = 'ai-resolved') AS ai_resolved,
          SUM(status = 'voicemail' AND voicemail_read = 0) AS unread_voicemail
        FROM calls WHERE started_at >= ?`).get(since);
      const stats = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v || 0]));
      stats.unread_voicemail = db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE status = 'voicemail' AND voicemail_read = 0`).get().n;
      res.json({ days, ...stats });
    });

    r.post('/calls', route(async (req, res) => {
      if (!provider.capabilities.outbound) throw new ValidationError(`${provider.label} cannot place outbound calls.`);
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const to = toE164(b.to);
      if (!to) throw new ValidationError('Enter a full phone number, including the area code.');
      if (!config.fromNumber && provider.name !== 'simulator') {
        throw new ValidationError('No business phone number is set up yet. Add SIGNAL_FROM_NUMBER to .env.');
      }
      if (db.prepare('SELECT 1 FROM calls WHERE user_id = ? AND ended_at IS NULL').get(req.user.id)) {
        return conflict(res, 'You are already on a call. Hang up first.');
      }
      const match = lookupNumber(to);
      const id = Number(db.prepare(`
        INSERT INTO calls (provider, direction, from_number, to_number, status, user_id, customer_id, lead_id, handled_by)
        VALUES (?, 'outbound', ?, ?, 'ringing', ?, ?, ?, 'agent')`)
        .run(provider.name, config.fromNumber, to, req.user.id, match.customer_id, match.lead_id).lastInsertRowid);
      let client = null;
      try {
        const result = await provider.placeCall({ callId: id, to, from: config.fromNumber, user: req.user });
        if (result.providerCallId) setFields(id, { provider_call_id: result.providerCallId });
        client = result.client || null; // e.g. "dial this number from the browser softphone"
      } catch (err) {
        core.event({ type: 'call.ended', callId: id, reason: 'failed' });
        return carrierError(res, err, 'place the call');
      }
      res.status(201).json({ ...publish(id), client });
    }));

    r.post('/calls/:id/answer', route(async (req, res) => {
      const call = loadCall(req);
      if (!call) return res.status(404).json({ error: 'Call not found.' });
      if (call.direction !== 'inbound' || call.status !== 'ringing' || call.ended_at) {
        return conflict(res, 'This call was already answered or has ended.');
      }
      if (db.prepare('SELECT 1 FROM calls WHERE user_id = ? AND ended_at IS NULL AND id <> ?').get(req.user.id, call.id)) {
        return conflict(res, 'You are already on a call. Hang up first.');
      }
      const claimed = db.prepare(`UPDATE calls SET user_id = ? WHERE id = ? AND status = 'ringing' AND user_id IS NULL AND ended_at IS NULL`)
        .run(req.user.id, call.id).changes;
      if (!claimed) return conflict(res, 'Someone else already answered this call.');
      broadcast('claimed', { id: call.id, user_id: req.user.id, user_name: req.user.name });
      let client = null;
      try {
        const result = await provider.answer({ call: getCall(call.id), user: req.user });
        client = result?.client || null; // e.g. "join this call from the browser softphone"
      } catch (err) {
        setFields(call.id, { user_id: null });
        return carrierError(res, err, 'connect the call');
      }
      res.json({ ...getCall(call.id), client });
    }));

    r.post('/calls/:id/hangup', route(async (req, res) => {
      const call = loadCall(req);
      if (!call) return res.status(404).json({ error: 'Call not found.' });
      if (call.ended_at) return res.json(call);
      if (call.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'You can only hang up your own calls.' });
      }
      try {
        await provider.hangup({ call });
      } catch (err) {
        return carrierError(res, err, 'hang up');
      }
      res.json(getCall(call.id));
    }));

    r.post('/calls/:id/digits', route(async (req, res) => {
      const call = loadCall(req);
      if (!call || call.ended_at || call.user_id !== req.user.id) return res.status(404).json({ error: 'No active call.' });
      const digits = String(req.body?.digits || '');
      if (!/^[0-9*#]{1,32}$/.test(digits)) throw new ValidationError('Digits may only contain 0-9, * and #.');
      if (provider.sendDigits) {
        try { await provider.sendDigits({ call, digits }); } catch (err) { return carrierError(res, err, 'send the keypad tones'); }
      }
      res.json({ ok: true });
    }));

    r.put('/calls/:id/notes', route((req, res) => {
      const call = loadCall(req);
      if (!call) return res.status(404).json({ error: 'Call not found.' });
      if (call.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'You can only add notes to your own calls.' });
      }
      const text = String(req.body?.notes ?? '').trim();
      if (text.length > 4000) throw new ValidationError('Notes must be 4000 characters or fewer.');
      setFields(call.id, { notes: text || null });
      syncActivity(call.id);
      res.json(publish(call.id));
    }));

    // Browser softphone sign-in token for the carrier (short-lived, per team member).
    r.post('/client-token', route(async (req, res) => {
      if (!provider.clientToken) return res.status(404).json({ error: 'This phone provider has no browser softphone.' });
      res.json({ token: await provider.clientToken(req.user) });
    }));

    // The team member's own softphone reports when their call connects or ends. Carriers
    // report this too; whichever arrives first wins, and repeats are ignored.
    r.post('/calls/:id/client-event', route((req, res) => {
      const call = loadCall(req);
      if (!call || call.user_id !== req.user.id) return res.status(404).json({ error: 'No such call.' });
      const event = req.body?.event;
      if (event === 'answered') core.event({ type: 'call.answered', callId: call.id, userId: req.user.id });
      else if (event === 'ended') core.event({ type: 'call.ended', callId: call.id, reason: 'completed' });
      else throw new ValidationError('Unknown event.');
      res.json(getCall(call.id));
    }));

    // Plays a voicemail or call recording through CRaM, so the carrier's credentials
    // never reach the browser.
    r.get('/calls/:id/audio', route(async (req, res) => {
      const call = loadCall(req);
      const url = call && (req.query.kind === 'recording' ? call.recording_url : call.voicemail_url);
      if (!url || !provider.fetchMedia) return res.status(404).json({ error: 'No audio for this call.' });
      const upstream = await provider.fetchMedia(url);
      if (!upstream.ok || !upstream.body) return res.status(502).json({ error: 'The phone provider could not send the audio.' });
      res.set('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
      res.set('Cache-Control', 'private, max-age=3600');
      const { Readable } = require('stream');
      Readable.fromWeb(upstream.body).pipe(res);
    }));

    r.get('/voicemails', (req, res) => {
      res.json(db.prepare(`${CALL_VIEW} WHERE c.status = 'voicemail' ORDER BY c.started_at DESC, c.id DESC LIMIT 200`).all());
    });

    r.post('/voicemails/:id/read', route((req, res) => {
      const call = loadCall(req);
      if (!call || call.status !== 'voicemail') return res.status(404).json({ error: 'Voicemail not found.' });
      setFields(call.id, { voicemail_read: req.body?.read === false ? 0 : 1 });
      res.json(publish(call.id));
    }));

    // Removes the call from the phone app. The CRM activity stays (delete it in the CRM).
    r.delete('/calls/:id', requireAdmin, route((req, res) => {
      const call = loadCall(req);
      if (!call) return res.status(404).json({ error: 'Call not found.' });
      if (!call.ended_at) return conflict(res, 'Hang up before deleting the call.');
      db.prepare('DELETE FROM calls WHERE id = ?').run(call.id);
      broadcast('deleted', { id: call.id });
      res.json({ message: 'Call deleted.' });
    }));

    // Phone book: every CRM lead and customer that has a phone number.
    r.get('/directory', (req, res) => {
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const like = `%${search}%`;
      const leads = db.prepare(`
        SELECT 'lead' AS kind, l.id, l.contact_name AS name, c.company_name AS company, l.phone, l.email, l.position, l.customer_id
          FROM leads l LEFT JOIN customers c ON l.customer_id = c.id
         WHERE l.phone IS NOT NULL AND l.phone <> ''
           AND (? = '' OR l.contact_name LIKE ? OR c.company_name LIKE ? OR l.phone LIKE ? OR l.email LIKE ?)
         ORDER BY l.contact_name COLLATE NOCASE LIMIT 500`).all(search, like, like, like, like);
      const customers = db.prepare(`
        SELECT 'customer' AS kind, id, company_name AS name, industry AS company, phone, email, NULL AS position, id AS customer_id
          FROM customers
         WHERE phone IS NOT NULL AND phone <> ''
           AND (? = '' OR company_name LIKE ? OR phone LIKE ? OR email LIKE ?)
         ORDER BY company_name COLLATE NOCASE LIMIT 500`).all(search, like, like, like);
      res.json([...leads, ...customers].map((e) => ({ ...e, dialable: toE164(e.phone) })));
    });

    // Simulator only: fake an inbound call so the whole flow can be tried end to end.
    r.post('/simulate', requireAdmin, route((req, res) => {
      if (typeof provider.simulateInbound !== 'function') {
        return res.status(400).json({ error: 'Simulated calls are only available with the simulator provider.' });
      }
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const from = toE164(b.from);
      if (!from) throw new ValidationError('Enter the caller\'s full phone number.');
      const scenario = ['ring', 'ai', 'voicemail'].includes(b.scenario) ? b.scenario : 'ring';
      provider.simulateInbound({ from, to: config.fromNumber, scenario });
      res.status(202).json({ message: 'Simulated call started.' });
    }));

    app.use('/api/signal', r);
  }

  // -------------------------------------------------------------------------
  // The phone app itself (the built Voip React app), served at /phone
  // -------------------------------------------------------------------------
  function mountPhoneApp(app) {
    const dir = path.resolve(process.env.PHONE_APP_DIR || path.join(__dirname, '..', '..', 'Voip', 'dist', 'spa'));
    const indexFile = path.join(dir, 'index.html');
    app.use('/phone', express.static(dir, { index: false, maxAge: '7d', immutable: true }));
    app.get(['/phone', '/phone/*'], (req, res) => {
      if (!fs.existsSync(indexFile)) {
        return res.status(503).type('text').send('The phone app has not been built yet. Run "npm run build" in the Voip folder, or set PHONE_APP_DIR.');
      }
      res.set('Cache-Control', 'no-cache');
      res.sendFile(indexFile);
    });
  }

  function shutdown() {
    clearInterval(heartbeat);
    for (const client of clients) client.res.end();
    clients.clear();
    provider.shutdown?.();
  }

  // Extra Content-Security-Policy sources the carrier's browser softphone needs.
  const csp = provider.csp || {};

  return { mountWebhooks, mountApi, mountPhoneApp, shutdown, core, csp };
}

module.exports = { createSignal };
