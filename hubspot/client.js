/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Read-only HubSpot access. This file only ever sends GET requests.

const { execFile } = require('child_process');
const { promisify } = require('util');
const { PROPERTIES } = require('./map');

const run = promisify(execFile);

// Used on a server: an access token from HUBSPOT_ACCESS_TOKEN.
function tokenGet(token) {
  return async (path) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`https://api.hubapi.com${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
      });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await new Promise((resolve) => { setTimeout(resolve, attempt * 2000); });
        continue;
      }
      const detail = await res.json().catch(() => ({}));
      throw new Error(`HubSpot answered ${res.status}: ${detail.message || res.statusText}`);
    }
  };
}

// Used for testing on a Mac: the account already connected to the HubSpot CLI.
function cliGet(command = 'hs') {
  return async (path) => {
    const { stdout } = await run(command, ['api', path, '--method', 'GET'], { maxBuffer: 64 * 1024 * 1024 });
    const data = JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1));
    if (data.status === 'error') throw new Error(`HubSpot: ${data.message}`);
    return data;
  };
}

async function fetchAll(get, type) {
  const records = [];
  let after;
  do {
    const query = new URLSearchParams({ limit: '100', archived: 'false', properties: PROPERTIES[type].join(',') });
    if (type === 'deals') query.set('associations', 'contacts');
    if (after) query.set('after', after);
    const page = await get(`/crm/v3/objects/${type}?${query}`);
    // Stop rather than treat an unexpected answer as "no records".
    if (!Array.isArray(page.results)) throw new Error(`Unexpected answer from HubSpot for ${type}.`);
    records.push(...page.results);
    after = page.paging?.next?.after;
  } while (after);
  return records;
}

module.exports = { tokenGet, cliGet, fetchAll };

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
