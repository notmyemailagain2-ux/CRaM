/*
 * Copyright Mor3 Inc., 2026 All Rights Reserved.
 */

'use strict';

// Provider registry. The phone system talks to carriers only through the adapter
// contract described in providers/README.md, so switching from the simulator to
// Nextiva, Twilio, Telnyx or anyone else means adding one file here and setting
// SIGNAL_PROVIDER in .env. Nothing else in CRaM changes.

const { createSimulator } = require('./simulator');
const { createSinch } = require('./sinch');
const { createTwilio } = require('./twilio');

const PROVIDERS = {
  simulator: createSimulator,
  twilio: createTwilio,
  sinch: createSinch,
  // telnyx: require('./telnyx').createTelnyx,
  // nextiva: require('./nextiva').createNextiva,
};

function loadProvider(name = process.env.SIGNAL_PROVIDER || 'simulator') {
  const factory = PROVIDERS[name];
  if (!factory) {
    throw new Error(`Unknown SIGNAL_PROVIDER "${name}". Available: ${Object.keys(PROVIDERS).join(', ')}.`);
  }
  return factory();
}

module.exports = { loadProvider, PROVIDERS };
