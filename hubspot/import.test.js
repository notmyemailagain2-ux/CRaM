/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { importRecords } = require('./import');
const { fetchAll } = require('./client');

function newDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, company_name TEXT NOT NULL, industry TEXT, website TEXT,
      phone TEXT, email TEXT, address TEXT, city TEXT, state TEXT, country TEXT, postal_code TEXT, annual_revenue TEXT,
      employee_count TEXT, description TEXT, status TEXT, updated_at DATETIME);
    CREATE TABLE leads (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER REFERENCES customers (id), contact_name TEXT NOT NULL,
      email TEXT, phone TEXT, position TEXT, source TEXT, status TEXT, priority TEXT DEFAULT 'medium', notes TEXT, updated_at DATETIME);
    CREATE TABLE deals (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER REFERENCES customers (id), lead_id INTEGER REFERENCES leads (id),
      deal_name TEXT NOT NULL, value TEXT, currency TEXT, stage TEXT, probability INTEGER, expected_close_date DATE, description TEXT, updated_at DATETIME);`);
  return db;
}

const T1 = '2026-12-01T00:00:00Z';
const T2 = '2026-12-02T00:00:00Z';
const sample = (updatedAt = T1, title = 'CEO') => ({
  companies: [{ id: '10', updatedAt, properties: { name: 'Acme', domain: 'acme.test', industry: 'COMPUTER_SOFTWARE' } }],
  contacts: [{ id: '20', updatedAt, properties: { firstname: 'Ada', lastname: 'Li', email: 'ADA@acme.test', jobtitle: title, associatedcompanyid: '10' } }],
  deals: [{ id: '30', updatedAt, properties: { dealname: 'Big', amount: '1500.50', dealstage: 'contractsent', closedate: '2026-12-31T10:00:00Z',
    hs_deal_stage_probability: '0.9', hs_primary_associated_company: '10' }, associations: { contacts: { results: [{ id: '20' }] } } }],
});

test('creates linked records', () => {
  const db = newDb();
  importRecords(db, sample());
  const c = db.prepare('SELECT * FROM customers').get();
  const l = db.prepare('SELECT * FROM leads').get();
  const d = db.prepare('SELECT * FROM deals').get();
  assert.equal(c.industry, 'Computer Software');
  assert.equal(c.website, 'https://acme.test/');
  assert.deepEqual([l.contact_name, l.email, l.customer_id, l.status, l.source], ['Ada Li', 'ada@acme.test', c.id, 'new', 'HubSpot']);
  assert.deepEqual([d.customer_id, d.lead_id, d.value, d.stage, d.probability, d.expected_close_date],
    [c.id, l.id, '1500.5', 'negotiation', 90, '2026-12-31']);
});

test('running twice makes no duplicates, and HubSpot never replaces CRaM values', () => {
  const db = newDb();
  importRecords(db, sample());
  db.exec("UPDATE leads SET notes = 'ours', status = 'qualified', position = 'edited'");
  const again = importRecords(db, sample());
  assert.deepEqual(again.contacts, { created: 0, matched: 0, filled: 0, unchanged: 1, skipped: 0 });
  assert.equal(db.prepare('SELECT position FROM leads').get().position, 'edited');
  importRecords(db, sample(T2, 'CTO')); // changed in HubSpot
  const l = db.prepare('SELECT * FROM leads').all();
  assert.equal(l.length, 1);
  assert.deepEqual([l[0].position, l[0].notes, l[0].status], ['edited', 'ours', 'qualified']);
});

test('fills in blanks when a HubSpot record changes', () => {
  const db = newDb();
  importRecords(db, sample(T1, ''));
  db.exec("UPDATE deals SET stage = 'proposal', value = '99'");
  const s = importRecords(db, sample(T2, 'CTO'));
  assert.equal(s.contacts.filled, 1);
  assert.equal(db.prepare('SELECT position FROM leads').get().position, 'CTO');
  const d = db.prepare('SELECT stage, value FROM deals').get();
  assert.deepEqual([d.stage, d.value], ['proposal', '99']);
});

test('links to records the team already entered', () => {
  const db = newDb();
  db.exec(`INSERT INTO customers (company_name, website) VALUES ('Acme Incorporated', 'https://www.acme.test/');
    INSERT INTO leads (contact_name, email, phone) VALUES ('Ada L.', 'Ada@Acme.test', '555');`);
  const s = importRecords(db, sample());
  assert.deepEqual([s.companies.matched, s.contacts.matched, s.companies.created, s.contacts.created], [1, 1, 0, 0]);
  const l = db.prepare('SELECT * FROM leads').all();
  assert.equal(l.length, 1);
  assert.deepEqual([l[0].contact_name, l[0].phone, l[0].position, l[0].customer_id], ['Ada L.', '555', 'CEO', 1]);
  assert.equal(importRecords(db, sample()).contacts.unchanged, 1);
});

test('same company name with a different website is a different company', () => {
  const db = newDb();
  db.exec("INSERT INTO customers (company_name, website) VALUES ('Acme', 'https://other.test/')");
  assert.equal(importRecords(db, sample()).companies.created, 1);
});

test('records deleted in CRaM stay deleted', () => {
  const db = newDb();
  importRecords(db, sample());
  db.exec('UPDATE deals SET lead_id = NULL; DELETE FROM leads');
  assert.equal(importRecords(db, sample(T2)).contacts.skipped, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM leads').get().n, 0);
  assert.equal(db.prepare('SELECT lead_id FROM deals').get().lead_id, null);
});

test('preview saves nothing', () => {
  const db = newDb();
  assert.equal(importRecords(db, sample(), { dryRun: true }).companies.created, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM customers').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'hubspot_links'").get().n, 0);
});

test('drops unsafe values, skips other currencies, warns on custom stages', () => {
  const db = newDb();
  const s = importRecords(db, {
    companies: [{ id: '1', updatedAt: T1, properties: { website: 'javascript:alert(1)' } }],
    contacts: [{ id: '2', updatedAt: T1, properties: { email: 'not an email' } }],
    deals: [{ id: '3', updatedAt: T1, properties: { deal_currency_code: 'EUR' } },
      { id: '4', updatedAt: T1, properties: { dealstage: '999' } },
      { id: '5', updatedAt: T1, properties: { dealstage: '998', hs_is_closed: 'true', hs_is_closed_won: 'true' } }],
  });
  assert.equal(db.prepare('SELECT website FROM customers').get().website, null);
  assert.equal(db.prepare('SELECT email FROM leads').get().email, null);
  assert.deepEqual(db.prepare('SELECT stage FROM deals').all().map((r) => r.stage), ['prospecting', 'closed-won']);
  assert.equal(s.deals.skipped, 1);
  assert.equal(s.warnings.length, 2);
});

test('reads every page and rejects unexpected answers', async () => {
  const pages = [{ results: [{ id: '1' }], paging: { next: { after: 'x' } } }, { results: [{ id: '2' }] }];
  const paths = [];
  const all = await fetchAll(async (p) => { paths.push(p); return pages.shift(); }, 'companies');
  assert.equal(all.length, 2);
  assert.match(paths[1], /after=x/);
  await assert.rejects(fetchAll(async () => ({ message: 'nope' }), 'deals'), /Unexpected answer/);
});

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
