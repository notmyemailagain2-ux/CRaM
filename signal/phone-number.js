/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Phone number helpers. Every provider speaks E.164 (+15551234567), while numbers
// typed into the CRM can look like "(555) 123-4567" or "555.123.4567 x12".

const DEFAULT_COUNTRY_CODE = (process.env.SIGNAL_DEFAULT_COUNTRY_CODE || '1').replace(/\D/g, '') || '1';

// Returns an E.164 number, or null when the input can't be dialed.
function toE164(input) {
  if (input === undefined || input === null) return null;
  let text = String(input).trim();
  // Drop an extension ("x12", "ext. 12"): we can't dial those directly yet.
  text = text.replace(/\s*(x|ext\.?|extension)\s*\d+$/i, '');
  const hasPlus = text.startsWith('+');
  let digits = text.replace(/\D/g, '');
  if (!digits) return null;
  if (!hasPlus && digits.startsWith('00')) digits = digits.slice(2); // international prefix
  else if (!hasPlus) {
    if (DEFAULT_COUNTRY_CODE === '1') {
      if (digits.length === 10) digits = `1${digits}`;
      else if (!(digits.length === 11 && digits.startsWith('1'))) return null;
    } else if (!digits.startsWith(DEFAULT_COUNTRY_CODE)) {
      digits = DEFAULT_COUNTRY_CODE + digits.replace(/^0+/, '');
    }
  }
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

// Key used to compare numbers regardless of formatting: the last 10 digits
// (enough to be unique within a country, tolerant of missing country codes).
function matchKey(input) {
  const digits = String(input || '').replace(/\s*(x|ext\.?|extension)\s*\d+$/i, '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

module.exports = { toE164, matchKey };
