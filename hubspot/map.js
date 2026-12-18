/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Turns HubSpot records into CRaM column values. Imported data can't be sent back
// to a person to correct, so bad values are dropped or shortened, never rejected.

const PROPERTIES = {
  companies: ['name', 'domain', 'website', 'industry', 'phone', 'address', 'city', 'state', 'country', 'zip',
    'annualrevenue', 'numberofemployees', 'description'],
  contacts: ['firstname', 'lastname', 'email', 'phone', 'mobilephone', 'jobtitle', 'hs_lead_status',
    'lifecyclestage', 'associatedcompanyid'],
  deals: ['dealname', 'amount', 'deal_currency_code', 'dealstage', 'closedate', 'description',
    'hs_deal_stage_probability', 'hs_is_closed', 'hs_is_closed_won', 'hs_primary_associated_company'],
};

const LEAD_STATUS = {
  NEW: 'new', OPEN: 'new', ATTEMPTED_TO_CONTACT: 'contacted', CONNECTED: 'contacted', IN_PROGRESS: 'contacted',
  OPEN_DEAL: 'qualified', UNQUALIFIED: 'lost', BAD_TIMING: 'lost',
};

// Stages of HubSpot's standard sales pipeline. Custom stages fall back to
// "prospecting" (with a warning) unless HubSpot marks them as closed.
const DEAL_STAGE = {
  appointmentscheduled: 'prospecting', qualifiedtobuy: 'qualification', presentationscheduled: 'proposal',
  decisionmakerboughtin: 'negotiation', contractsent: 'negotiation', closedwon: 'closed-won', closedlost: 'closed-lost',
};

function text(value, max = 255) {
  const t = String(value ?? '').trim();
  return t ? t.slice(0, max) : null;
}

function email(value) {
  const t = text(value, 1000);
  return t && t.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t.toLowerCase() : null;
}

// Only http(s) links are kept, because CRaM shows them as clickable.
function website(value) {
  const t = text(value, 500);
  if (!t) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/]+:\d+(\/|$)/.test(t) ? t : `https://${t}`);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function money(value) {
  const t = text(value);
  const n = Number(t);
  return t && Number.isFinite(n) && n >= 0 ? String(Math.round(n * 100) / 100) : null;
}

function date(value) {
  const t = text(value);
  const ms = t ? (/^\d+$/.test(t) ? Number(t) : Date.parse(t)) : NaN;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// HubSpot stores industries like COMPUTER_SOFTWARE.
function industry(value) {
  const t = text(value, 100);
  if (!t || !/^[A-Z0-9_]+$/.test(t)) return t;
  return t.toLowerCase().replace(/_/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function company({ properties: p }) {
  return {
    values: {
      company_name: text(p.name, 200) || text(p.domain, 200) || 'Unnamed company',
      industry: industry(p.industry),
      website: website(p.website) || website(p.domain),
      phone: text(p.phone, 50),
      address: text(p.address, 300),
      city: text(p.city, 100),
      state: text(p.state, 100),
      country: text(p.country, 100),
      postal_code: text(p.zip, 20),
      annual_revenue: text(p.annualrevenue, 50),
      employee_count: text(p.numberofemployees, 50),
      description: text(p.description, 5000),
    },
    onCreate: { status: 'active' },
  };
}

function contact({ properties: p }, linked) {
  const name = [text(p.firstname), text(p.lastname)].filter(Boolean).join(' ');
  let status = LEAD_STATUS[p.hs_lead_status];
  if (p.lifecyclestage === 'customer') status = 'converted';
  else if (!status && p.lifecyclestage === 'opportunity') status = 'qualified';
  return {
    values: {
      customer_id: linked('companies', p.associatedcompanyid),
      contact_name: text(name, 200) || text(p.email, 200) || 'Unnamed contact',
      email: email(p.email),
      phone: text(p.phone, 50) || text(p.mobilephone, 50),
      position: text(p.jobtitle, 100),
    },
    onCreate: { status: status || 'new', source: 'HubSpot' },
  };
}

function deal({ id, properties: p, associations }, linked) {
  const currency = text(p.deal_currency_code, 10);
  if (currency && currency !== 'USD') {
    return { skip: `Deal ${id} is in ${currency}; CRaM only supports USD.` };
  }
  let stage = DEAL_STAGE[p.dealstage];
  let warning;
  if (p.hs_is_closed_won === 'true') stage = 'closed-won';
  else if (p.hs_is_closed === 'true') stage = 'closed-lost';
  else if (!stage) {
    stage = 'prospecting';
    warning = `Deal ${id} is in a custom HubSpot stage (${p.dealstage || 'none'}); imported as "prospecting".`;
  }
  const probability = Math.round(Number(p.hs_deal_stage_probability || 0) * 100);
  return {
    warning,
    values: {
      customer_id: linked('companies', p.hs_primary_associated_company),
      lead_id: linked('contacts', associations?.contacts?.results?.[0]?.id),
      deal_name: text(p.dealname, 200) || 'Untitled deal',
      value: money(p.amount),
      stage,
      probability: Math.min(100, Math.max(0, probability || 0)),
      expected_close_date: date(p.closedate),
      description: text(p.description, 5000),
    },
    onCreate: { currency: 'USD' },
  };
}

module.exports = { PROPERTIES, mappers: { companies: company, contacts: contact, deals: deal } };

/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */
