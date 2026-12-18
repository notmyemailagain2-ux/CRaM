#!/usr/bin/env node
/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Nightly database backup, run by cram-backup.timer. Safe while CRaM is running.
// A copy counts only after it passes checks; old copies are removed only after that.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB = process.env.CRAM_DB || '/home/cram/app/crm.db';
const DIR = process.env.CRAM_BACKUP_DIR || '/var/backups/cram';
const KEEP_DAYS = 30;
const KEEP_MIN = 7; // never go below this many copies, whatever their age
const TABLES = ['users', 'customers', 'leads', 'deals', 'activities'];

process.umask(0o077); // readable only by the cram user

const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const target = path.join(DIR, `crm-${stamp}.db`);
const partial = `${target}.partial`;

try {
  const live = new DatabaseSync(DB, { readOnly: true });
  live.exec('PRAGMA busy_timeout = 10000');
  live.prepare('VACUUM INTO ?').run(partial);
  live.close();

  const copy = new DatabaseSync(partial, { readOnly: true });
  const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
  if (check !== 'ok') throw new Error(`integrity check failed: ${check}`);
  const counts = TABLES.map((t) => [t, copy.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]);
  copy.close();
  if (!counts[0][1]) throw new Error('the copy has no user accounts');

  fs.renameSync(partial, target);
  console.log(`Backup OK: ${target} (${counts.map(([t, n]) => `${t}=${n}`).join(' ')})`);

  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const copies = fs.readdirSync(DIR).filter((f) => /^crm-[\d-]+\.db$/.test(f)).sort().reverse();
  for (const file of copies.slice(KEEP_MIN)) {
    const full = path.join(DIR, file);
    if (fs.statSync(full).mtimeMs < cutoff) {
      fs.unlinkSync(full);
      console.log(`Removed old backup: ${file}`);
    }
  }
} catch (err) {
  fs.rmSync(partial, { force: true });
  console.error(`Backup FAILED: ${err.message}`);
  process.exitCode = 1;
}

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
