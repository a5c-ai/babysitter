/**
 * How a release script is allowed to talk to the npm registry as us.
 *
 * Two ways exist, and a run must have exactly one of them:
 *
 * - `trusted`: npm trusted publishing. Inside a GitHub Actions job with the
 *   permission `id-token: write`, GitHub hands the job the two
 *   ACTIONS_ID_TOKEN_REQUEST_* variables; npm (11.5.1 or later) uses them to
 *   ask for a short-lived token for the one package it publishes. Nothing is
 *   stored.
 * - `token`: a stored token in NODE_AUTH_TOKEN.
 *
 * Neither is an ERROR. The helper used to end green with "skipping npm
 * publish" when NODE_AUTH_TOKEN was empty, so a run could finish successfully
 * having published nothing. A release script that cannot log in must say so
 * and stop.
 *
 * In `trusted` mode the caller empties NODE_AUTH_TOKEN before it starts npm:
 * the placeholder of actions/setup-node would otherwise be npm's silent
 * fallback.
 *
 * Both is an error as well: npm asks for the short-lived token first and falls
 * back to the stored one without a word, so a green run would not tell which
 * of the two published.
 *
 * This file starts nothing and reads only the environment it is given.
 */
'use strict';

/**
 * What actions/setup-node up to v6 puts into NODE_AUTH_TOKEN when a registry
 * address is given and no token: a placeholder, not a login. A test for
 * "NODE_AUTH_TOKEN is set" alone therefore says nothing.
 */
const SETUP_NODE_PLACEHOLDER = 'XXXXX-XXXXX-XXXXX-XXXXX';

function present(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'trusted' | 'token'}
 * @throws when the environment offers no way to log in, or both
 */
function resolveNpmAuthMode(env = process.env) {
  const trusted =
    present(env.NPM_ID_TOKEN) ||
    (present(env.ACTIONS_ID_TOKEN_REQUEST_URL) && present(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
  const token = present(env.NODE_AUTH_TOKEN) && env.NODE_AUTH_TOKEN.trim() !== SETUP_NODE_PLACEHOLDER;

  if (trusted && token) {
    throw new Error(
      'Both ways to log in to npm are present: the job has id-token: write (trusted publishing) and ' +
        'NODE_AUTH_TOKEN is set. npm would use the first and fall back to the second without saying so. ' +
        'Remove NODE_AUTH_TOKEN from this job, or the id-token permission.',
    );
  }
  if (trusted) return 'trusted';
  if (token) return 'token';
  throw new Error(
    'No way to log in to npm: the job has no id-token: write permission (trusted publishing) and ' +
      'NODE_AUTH_TOKEN is not set. Nothing was published. This is an error, not a skip: a release run ' +
      'must never end green without having published.',
  );
}

/**
 * A publish that failed because npm did not accept who we are, as npm words it.
 * With trusted publishing the short-lived token is requested anew for every
 * npm call, and that request can fail by itself; one more try is reasonable.
 * Nothing else is retried on this ground.
 *
 * @param {string} stderr
 * @returns {boolean}
 */
function isLoginFailure(stderr) {
  return /\b(ENEEDAUTH|E401)\b/.test(String(stderr || ''));
}

module.exports = { resolveNpmAuthMode, isLoginFailure, SETUP_NODE_PLACEHOLDER };
