/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Copies companies, contacts and deals from HubSpot into CRaM. Never changes HubSpot.
//   npm run hubspot:import              preview only, saves nothing
//   npm run hubspot:import -- --apply   save to the database
// Uses HUBSPOT_ACCESS_TOKEN if set, otherwise the account connected to the HubSpot CLI.

const path = require('path');
const fs = require('fs');

try {
  process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
  // No .env file.
}

const { DatabaseSync } = require('node:sqlite');
const { tokenGet, cliGet, fetchAll } = require('../hubspot/client');
const { importRecords, TABLES } = require('../hubspot/import');

async function main() {
  const apply = process.argv.includes('--apply');
  const dbPath = path.resolve(__dirname, '..', process.env.DB_PATH || 'crm.db');
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found at ${dbPath}. Start CRaM once to create it.`);

  const token = process.env.HUBSPOT_ACCESS_TOKEN;
  const get = token ? tokenGet(token) : cliGet();
  const records = {};
  for (const type of Object.keys(TABLES)) records[type] = await fetchAll(get, type); // all read before anything is saved

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  const { warnings, ...counts } = importRecords(db, records, { dryRun: !apply });
  db.close();

  console.log(`Database: ${dbPath}`);
  console.table(counts);
  for (const warning of warnings) console.warn(`[warn] ${warning}`);
  console.log(apply ? 'Import saved.' : 'Preview only, nothing was saved. Add --apply to save.');
}

main().catch((err) => {
  console.error(err.code === 'ENOENT' ? 'HubSpot CLI not found. Add it to your PATH or set HUBSPOT_ACCESS_TOKEN.' : `HubSpot import failed: ${err.message}`);
  process.exitCode = 1;
});

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
