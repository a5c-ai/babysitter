/**
 * How the release scripts log in to npm, and what the two publish workflows
 * must therefore carry. These tests start no program: they call one function
 * and read two workflow files.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const YAML = require('yaml');
const { resolveNpmAuthMode, isLoginFailure, SETUP_NODE_PLACEHOLDER } = require('../lib/npm-auth-mode.cjs');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GITHUB = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' };

test('a job with id-token: write logs in by trusted publishing', () => {
  assert.equal(resolveNpmAuthMode({ ...GITHUB }), 'trusted');
  assert.equal(resolveNpmAuthMode({ NPM_ID_TOKEN: 'id-token' }), 'trusted');
});

test('a stored token logs in as before', () => {
  assert.equal(resolveNpmAuthMode({ NODE_AUTH_TOKEN: 'fixture-token' }), 'token');
});

test('no way to log in is an error, never a skip', () => {
  for (const env of [
    {},
    { NODE_AUTH_TOKEN: '' },
    { NODE_AUTH_TOKEN: '   ' },
    { NODE_AUTH_TOKEN: SETUP_NODE_PLACEHOLDER },
    { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/token' },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token' },
  ]) {
    assert.throws(() => resolveNpmAuthMode(env), /No way to log in to npm/, JSON.stringify(env));
  }
});

test('both ways at once are refused: a green run must tell which one published', () => {
  assert.throws(() => resolveNpmAuthMode({ ...GITHUB, NODE_AUTH_TOKEN: 'fixture-token' }), /Both ways to log in/);
  // The placeholder is not a token, so it does not count as a second way.
  assert.equal(resolveNpmAuthMode({ ...GITHUB, NODE_AUTH_TOKEN: SETUP_NODE_PLACEHOLDER }), 'trusted');
});

test('only a refused login counts as a login failure', () => {
  assert.equal(isLoginFailure('npm error code ENEEDAUTH\nnpm error need auth'), true);
  assert.equal(isLoginFailure('npm error code E401'), true);
  assert.equal(isLoginFailure('npm error code E403\nnpm error 403 Forbidden'), false);
  assert.equal(isLoginFailure('npm error code E404'), false);
  assert.equal(isLoginFailure('You cannot publish over the previously published versions'), false);
  assert.equal(isLoginFailure(undefined), false);
});

// ---------------------------------------------------------------- the workflows

const NPM_STEP = 'Use an npm that can publish without a stored key';
const ENVIRONMENT = 'npm-publish';
/**
 * A step that talks to npm as us: it publishes, or it moves a channel tag.
 * Matrix jobs keep the publish command in `matrix.publish`.
 */
const WRITES_TO_NPM = /publish-package-from-tag\.mjs|release-promotion\.cjs promote|\$\{\{\s*matrix\.publish\s*\}\}/;

function readJobs(file) {
  const text = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', file), 'utf8');
  const workflow = YAML.parse(text);
  return { text, workflow, jobs: workflow.jobs || {} };
}

function idTokenOf(workflow, job) {
  const own = job.permissions;
  if (own !== undefined) return own === 'write-all' || (own && own['id-token'] === 'write');
  const top = workflow.permissions;
  return top === 'write-all' || Boolean(top && top['id-token'] === 'write');
}

for (const file of ['publish.yml', 'publish-packages-from-tag.yml']) {
  test(`${file}: no stored npm key is handed to any job`, () => {
    const { text } = readJobs(file);
    assert.doesNotMatch(text, /secrets\.NPM_TOKEN/, 'the workflow must not read the NPM_TOKEN secret');
    assert.doesNotMatch(text, /^\s*NODE_AUTH_TOKEN\s*:/m, 'no job may set NODE_AUTH_TOKEN');
  });
}

test('publish.yml: every job that publishes or moves a tag can log in by trusted publishing', () => {
  const { workflow, jobs } = readJobs('publish.yml');
  const writers = Object.entries(jobs).filter(([, job]) =>
    (job.steps || []).some((step) => WRITES_TO_NPM.test(String(step.run || ''))),
  );
  // Every publish_staging_* job and the promotion job, found by what they run and not by their names.
  const named = Object.keys(jobs).filter((name) => name.startsWith('publish_staging_') || name === 'promote_release_channel');
  assert.deepEqual(writers.map(([name]) => name).sort(), named.sort(), 'the jobs that write to npm are the publish jobs and the promotion job');
  for (const [name, job] of writers) {
    assert.ok(idTokenOf(workflow, job), `${name}: needs the permission id-token: write`);
    assert.equal(job.environment, ENVIRONMENT, `${name}: must run in the environment ${ENVIRONMENT}`);
    const steps = job.steps || [];
    const upgrade = steps.findIndex((step) => step.name === NPM_STEP);
    const firstWrite = steps.findIndex((step) => WRITES_TO_NPM.test(String(step.run || '')));
    assert.ok(upgrade >= 0, `${name}: needs the step "${NPM_STEP}"`);
    assert.ok(upgrade < firstWrite, `${name}: the npm step must come before the first publish or tag move`);
    assert.match(String(steps[upgrade].run), /npm install -g npm@11\.(2[1-9]|[3-9]\d)\.\d+\b/, `${name}: npm 11.21 or later, pinned`);
    assert.match(String(steps[upgrade].run), /echo "NODE_AUTH_TOKEN=" >> "\$GITHUB_ENV"/, `${name}: the placeholder key of setup-node must be emptied, or npm falls back to it`);
  }
});

test('publish.yml: no other job is in the publishing environment or holds the right by its own list', () => {
  const { jobs } = readJobs('publish.yml');
  for (const [name, job] of Object.entries(jobs)) {
    const writes = (job.steps || []).some((step) => WRITES_TO_NPM.test(String(step.run || '')));
    if (writes) continue;
    assert.notEqual(job.environment, ENVIRONMENT, `${name}: does not write to npm and must not be in ${ENVIRONMENT}`);
    assert.notEqual(job.permissions && job.permissions['id-token'], 'write', `${name}: does not write to npm and must not ask for id-token`);
  }
});

// npm trusts one workflow file per package, publish.yml. The tag workflow
// cannot log in, and must say so with an error before it does anything else.
test('publish-packages-from-tag.yml: stops with an error instead of publishing', () => {
  const { jobs } = readJobs('publish-packages-from-tag.yml');
  const gate = jobs.npm_login_gate;
  assert.ok(gate, 'the tag workflow must have the npm_login_gate job');
  assert.match(String(gate.if), /should_publish == 'true'/, 'the gate runs exactly when the workflow would publish');
  assert.match(JSON.stringify(gate.steps), /exit 1/, 'the gate fails the run');
  const needsOf = (job) => (Array.isArray(job.needs) ? job.needs : [job.needs]);
  for (const name of ['verify_release_artifacts', 'publish_non_plugin_packages']) {
    assert.ok(needsOf(jobs[name]).includes('npm_login_gate'), `${name} must wait for the gate, so a failed gate skips it`);
  }
  for (const [name, job] of Object.entries(jobs)) {
    assert.notEqual(job.environment, ENVIRONMENT, `${name}: the tag workflow must not enter ${ENVIRONMENT}`);
  }
});
