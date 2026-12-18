/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// One-way import: HubSpot -> CRaM.
//  - hubspot_links remembers which CRaM record came from which HubSpot record.
//  - CRaM owns its records. HubSpot can add new ones and fill in blank fields, but
//    never replaces a value that is already in CRaM.
//  - A HubSpot record that matches one already in CRaM (contact email, company website
//    or name) is linked to it instead of being added again.
//  - Records deleted in CRaM are not brought back. Records deleted in HubSpot stay in CRaM.

const { mappers } = require('./map');

// Companies first: contacts and deals point at them.
const TABLES = { companies: 'customers', contacts: 'leads', deals: 'deals' };

const hostOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
};

// Finds a record the team already entered that isn't linked to HubSpot yet.
function findExisting(db, type, values) {
  const unlinked = (table) => `SELECT * FROM ${table} WHERE id NOT IN (SELECT crm_id FROM hubspot_links WHERE object_type = '${type}')`;
  if (type === 'contacts' && values.email) {
    return db.prepare(`${unlinked('leads')} AND LOWER(TRIM(email)) = ? ORDER BY id LIMIT 1`).get(values.email);
  }
  if (type === 'companies') {
    const rows = db.prepare(`${unlinked('customers')} ORDER BY id`).all();
    const host = hostOf(values.website);
    const name = values.company_name.toLowerCase();
    return rows.find((r) => host && hostOf(r.website) === host)
      // Same name counts only if the websites don't show they are different companies.
      || rows.find((r) => r.company_name.trim().toLowerCase() === name && !(host && hostOf(r.website)));
  }
  return undefined;
}

function importRecords(db, recordsByType, { dryRun = false } = {}) {
  const summary = { warnings: [] };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hubspot_links (
        object_type TEXT NOT NULL,
        hubspot_id TEXT NOT NULL,
        crm_id INTEGER NOT NULL,
        hubspot_updated_at TEXT,
        PRIMARY KEY (object_type, hubspot_id)
      )`);
    const findLink = db.prepare('SELECT crm_id, hubspot_updated_at FROM hubspot_links WHERE object_type = ? AND hubspot_id = ?');
    const saveLink = db.prepare(`INSERT INTO hubspot_links (object_type, hubspot_id, crm_id, hubspot_updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (object_type, hubspot_id) DO UPDATE SET hubspot_updated_at = excluded.hubspot_updated_at`);
    const exists = (table, id) => !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
    const linked = (type, hubspotId) => {
      const link = hubspotId ? findLink.get(type, String(hubspotId)) : null;
      return link && exists(TABLES[type], link.crm_id) ? link.crm_id : null;
    };

    for (const [type, table] of Object.entries(TABLES)) {
      const counts = { created: 0, matched: 0, filled: 0, unchanged: 0, skipped: 0 };
      summary[type] = counts;
      for (const record of recordsByType[type] || []) {
        const id = String(record.id);
        const link = findLink.get(type, id);
        if (link && !exists(table, link.crm_id)) { counts.skipped++; continue; } // deleted in CRaM
        if (link && link.hubspot_updated_at === record.updatedAt) { counts.unchanged++; continue; }

        const mapped = mappers[type](record, linked);
        if (mapped.skip) { counts.skipped++; summary.warnings.push(mapped.skip); continue; }
        if (mapped.warning) summary.warnings.push(mapped.warning);

        const current = link
          ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(link.crm_id)
          : findExisting(db, type, mapped.values);
        let crmId = current?.id;
        if (current) {
          const blank = (v) => v === null || v === '';
          const cols = Object.keys(mapped.values).filter((c) => blank(current[c]) && !blank(mapped.values[c]));
          if (cols.length) {
            db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
              .run(...cols.map((c) => mapped.values[c]), crmId);
          }
          counts[link ? (cols.length ? 'filled' : 'unchanged') : 'matched']++;
        } else {
          const row = { ...mapped.onCreate, ...mapped.values };
          const cols = Object.keys(row);
          crmId = Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
            .run(...Object.values(row)).lastInsertRowid);
          counts.created++;
        }
        saveLink.run(type, id, crmId, record.updatedAt ?? null);
      }
    }
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    return summary;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { importRecords, TABLES };

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
