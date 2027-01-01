/**
 * The release verifier installs a package together with the packages of the
 * same tree it depends on, from the tarballs of the same run.
 *
 * A release publishes every package of the tree together. A package that is
 * installed for verification with its siblings taken from the registry is
 * verified against the siblings published BEFORE, so a package that needs
 * something new in a sibling fails a gate it should pass, and a package that
 * only works with an old sibling passes a gate it should fail.
 *
 * The stand-ins are in fixtures/fix011/siblings. The registry is a stand-in on
 * 127.0.0.1 that serves what the test gives it and records every request, so
 * no test here reaches a real registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const verifierPath = path.join(repoRoot, 'scripts', 'verify-release-artifacts.mjs');
const siblingsRoot = path.join(repoRoot, 'scripts', '__tests__', 'fixtures', 'fix011', 'siblings');

const VERIFY_TIMEOUT_MS = 240000;
const PROVIDER = 'fix011-sibling-provider';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `fix011-siblings-${label}-`));
}

/** Packs a stand-in the way a registry would hold it. */
async function packForRegistry(fixtureName, destination) {
  const fixtureDir = path.join(siblingsRoot, fixtureName);
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'package.json'), 'utf8'));
  const into = path.join(destination, fixtureName);
  fs.mkdirSync(into, { recursive: true });
  await execFileAsync('npm', ['pack', '--ignore-scripts', '--pack-destination', into], { cwd: fixtureDir });
  const [filename] = fs.readdirSync(into).filter((entry) => entry.endsWith('.tgz'));
  assert.ok(filename, `npm pack wrote no tarball for ${fixtureName}`);
  return { manifest, filename, bytes: fs.readFileSync(path.join(into, filename)) };
}

/**
 * A registry on 127.0.0.1 that serves the given packed packages, answers 404
 * for everything else, and records the path of every request.
 */
async function startStandInRegistry(packages) {
  const requests = [];
  const byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));
  const server = http.createServer((request, response) => {
    const requested = decodeURIComponent(request.url.split('?')[0]).replace(/^\//, '');
    requests.push(requested);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const [name, , file] = requested.split('/');
    const pkg = byName.get(name);
    if (pkg && file === undefined) {
      const { private: _private, ...published } = pkg.manifest;
      const body = JSON.stringify({
        name,
        'dist-tags': { latest: pkg.manifest.version },
        versions: {
          [pkg.manifest.version]: {
            ...published,
            dist: {
              tarball: `${origin}/${name}/-/${pkg.filename}`,
              integrity: `sha512-${crypto.createHash('sha512').update(pkg.bytes).digest('base64')}`,
              shasum: crypto.createHash('sha1').update(pkg.bytes).digest('hex'),
            },
          },
        },
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(body);
      return;
    }
    if (pkg && file === pkg.filename) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(pkg.bytes);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The surrounding environment with the stand-in as the only registry and an empty cache of its own. */
function registryEnv(registryUrl, scratch) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('npm_config_') || lower === 'npm_token' || lower === 'node_auth_token') continue;
    env[key] = value;
  }
  const userConfig = path.join(scratch, 'empty-npmrc');
  const globalConfig = path.join(scratch, 'empty-global-npmrc');
  fs.writeFileSync(userConfig, '');
  fs.writeFileSync(globalConfig, '');
  return {
    ...env,
    npm_config_registry: registryUrl,
    npm_config_cache: path.join(scratch, 'npm-cache'),
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    npm_config_fetch_retries: '0',
  };
}

async function runVerifier(fixtureNames, { registry, scratch, extraArgs = [] }) {
  const reportDir = path.join(scratch, 'reports');
  const args = [verifierPath, '--report-dir', reportDir, ...extraArgs];
  for (const name of fixtureNames) args.push('--package-dir', path.join(siblingsRoot, name));
  const options = { cwd: repoRoot, timeout: VERIFY_TIMEOUT_MS, env: registryEnv(registry.url, scratch) };
  let outcome;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, options);
    outcome = { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    outcome = { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
  const report = (packageName) => {
    const reportPath = path.join(reportDir, `${packageName}.json`);
    assert.ok(fs.existsSync(reportPath), `expected a report at ${reportPath}\n${outcome.stderr}`);
    return JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  };
  return { ...outcome, report };
}

async function withRegistry(label, registryFixtures, body) {
  const scratch = tempDir(label);
  const packed = [];
  for (const name of registryFixtures) packed.push(await packForRegistry(name, path.join(scratch, 'registry')));
  const registry = await startStandInRegistry(packed);
  try {
    await body({ registry, scratch });
  } finally {
    await registry.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

for (const strategy of ['hoisted', 'nested']) {
  test(
    `a package that needs something only the sibling of this tree has passes, and the registry is not asked for the sibling (${strategy})`,
    { timeout: VERIFY_TIMEOUT_MS },
    async () => {
      // The registry has the provider too: same name, same version, older
      // contents. That is the state before every release.
      await withRegistry(`new-${strategy}`, ['provider-published'], async ({ registry, scratch }) => {
        const result = await runVerifier(['consumer', 'provider'], {
          registry,
          scratch,
          extraArgs: ['--install-strategy', strategy],
        });
        const report = result.report('fix011-sibling-consumer');
        assert.equal(
          result.code,
          0,
          `the consumer must be verified against the provider of this tree\n${result.stderr}\n${JSON.stringify(report.failures)}`,
        );
        assert.equal(report.status, 'passed');
        assert.equal(report.steps.imports.status, 'passed');
        assert.deepEqual(
          report.steps.install.siblingsFromThisRun.map((entry) => entry.package),
          [PROVIDER],
          'the report must say which siblings came from this run',
        );
        assert.deepEqual(
          registry.requests.filter((requested) => requested.startsWith(PROVIDER)),
          [],
          'the registry must not be asked for a package of this tree',
        );
      });
    },
  );
}

test(
  'a sibling named as a peer dependency comes from this run too',
  { timeout: VERIFY_TIMEOUT_MS },
  async () => {
    await withRegistry('peer', ['provider-published'], async ({ registry, scratch }) => {
      const result = await runVerifier(['consumer-peer', 'provider'], { registry, scratch });
      const report = result.report('fix011-sibling-consumer-peer');
      assert.equal(result.code, 0, `${result.stderr}\n${JSON.stringify(report.failures)}`);
      assert.deepEqual(
        report.steps.install.siblingsFromThisRun.map((entry) => entry.package),
        [PROVIDER],
      );
      assert.deepEqual(
        registry.requests.filter((requested) => requested.startsWith(PROVIDER)),
        [],
        'the registry must not be asked for a package of this tree',
      );
    });
  },
);

test(
  'a package of this tree that npm takes from the registry fails the install step and is named',
  { timeout: VERIFY_TIMEOUT_MS },
  async () => {
    // The consumer declares only the bridge, a package outside the tree. The
    // bridge depends on the provider, so the provider of the REGISTRY is what
    // npm installs. The consumer works with it; only the check can tell.
    await withRegistry('taken', ['provider-published', 'bridge'], async ({ registry, scratch }) => {
      const result = await runVerifier(['consumer-through-outside', 'provider'], { registry, scratch });
      assert.notEqual(result.code, 0, 'a sibling taken from the registry must fail the run');
      const report = result.report('fix011-sibling-consumer-through-outside');
      assert.equal(report.status, 'failed');
      assert.equal(report.steps.install.status, 'failed');
      const failure = report.failures.join('\n');
      assert.match(failure, /not installed from the tarballs of this run/);
      assert.ok(failure.includes(`${PROVIDER}@1.0.0`), `the failure must name the package and version: ${failure}`);
      assert.ok(failure.includes(registry.url), `the failure must name where it came from: ${failure}`);
      assert.ok(result.stderr.includes(PROVIDER), 'the run output must name the package too');
    });
  },
);

test(
  'the same package is accepted from the registry when it is not part of the tree of this run',
  { timeout: VERIFY_TIMEOUT_MS },
  async () => {
    await withRegistry('outside', ['provider-published', 'bridge'], async ({ registry, scratch }) => {
      const result = await runVerifier(['consumer-through-outside'], { registry, scratch });
      const report = result.report('fix011-sibling-consumer-through-outside');
      assert.equal(result.code, 0, `${result.stderr}\n${JSON.stringify(report.failures)}`);
      assert.deepEqual(report.steps.install.siblingsFromThisRun, []);
      assert.ok(
        registry.requests.some((requested) => requested.startsWith(PROVIDER)),
        'a package outside the tree still comes from the registry',
      );
    });
  },
);

for (const strategy of ['hoisted', 'nested']) {
  test(
    `a sibling that is imported but not declared is still missing in the clean consumer (${strategy})`,
    { timeout: VERIFY_TIMEOUT_MS },
    async () => {
      await withRegistry(`undeclared-${strategy}`, ['provider-published'], async ({ registry, scratch }) => {
        const result = await runVerifier(['undeclared', 'provider'], {
          registry,
          scratch,
          extraArgs: ['--install-strategy', strategy],
        });
        assert.notEqual(result.code, 0, 'an undeclared dependency on a sibling must still fail');
        const report = result.report('fix011-sibling-undeclared');
        assert.equal(report.steps.install.status, 'passed');
        assert.equal(report.steps.imports.status, 'failed');
        assert.ok(
          report.failures.some((failure) => failure.includes(PROVIDER)),
          `the failure must name the undeclared sibling: ${JSON.stringify(report.failures)}`,
        );
        // The provider itself is sound and is verified in the same run.
        assert.equal(result.report(PROVIDER).status, 'passed');
      });
    },
  );
}

test('two directories of one run may not carry the same package name', { timeout: VERIFY_TIMEOUT_MS }, async () => {
  await withRegistry('same-name', [], async ({ registry, scratch }) => {
    const result = await runVerifier(['provider', 'provider-published'], { registry, scratch });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /has the name of another package of this run: fix011-sibling-provider/);
  });
});
