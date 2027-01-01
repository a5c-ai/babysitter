/**
 * A release script started by a test must never start the real npm.
 *
 * On Windows the scripts start npm through cmd.exe, which skips a file
 * without an extension, so a stand-in named `npm` alone is not picked up
 * there. These tests hold the guard that refuses every npm that is not the
 * stand-in (scripts/lib/stand-in-npm-guard.cjs).
 * They start no npm at all: every "npm" in here is a file that is never run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { addWindowsStandIn, standInEnv, DEAD_REGISTRY } from './lib/stand-in-npm.mjs';

const require = createRequire(import.meta.url);
const { assertStandInNpmInTest, inTestEnvironment, resolveProgram } = require('../lib/stand-in-npm-guard.cjs');

function temporaryDirectory(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function directoryWithNpm(t, { cmd = true } = {}) {
  const directory = temporaryDirectory(t, 'stand-in-guard-');
  fs.writeFileSync(path.join(directory, 'npm'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(directory, 'npm'), 0o755);
  if (cmd) fs.writeFileSync(path.join(directory, 'npm.cmd'), '@echo off\r\n');
  return directory;
}

function testEnv(standInDirectory, pathEntries) {
  return {
    RELEASE_TOOLING_TEST: '1',
    RELEASE_TOOLING_STAND_IN_NPM_DIR: standInDirectory,
    PATH: pathEntries.join(path.delimiter),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };
}

test('outside a test environment the guard does nothing', () => {
  assert.equal(inTestEnvironment({}), false);
  assert.doesNotThrow(() => assertStandInNpmInTest('npm', { env: { PATH: '' } }));
});

test('node --test marks a test environment, and so does the explicit variable', () => {
  assert.equal(inTestEnvironment({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(inTestEnvironment({ RELEASE_TOOLING_TEST: '1' }), true);
});

test('the stand-in first on PATH is accepted', (t) => {
  const standIn = directoryWithNpm(t);
  const real = directoryWithNpm(t);
  const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
  assert.doesNotThrow(() => assertStandInNpmInTest('npm', { env: testEnv(standIn, [standIn, real]), cwd }));
});

test('an npm that is not the stand-in is refused', (t) => {
  const standIn = directoryWithNpm(t);
  const real = directoryWithNpm(t);
  const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
  assert.throws(
    () => assertStandInNpmInTest('npm', { env: testEnv(standIn, [real, standIn]), cwd }),
    /Refusing to start npm in a test environment/,
  );
});

test('a test that declares no stand-in directory may start no npm', (t) => {
  const real = directoryWithNpm(t);
  const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
  assert.throws(
    () => assertStandInNpmInTest('npm', { env: { NODE_TEST_CONTEXT: 'child-v8', PATH: real, PATHEXT: '.CMD' }, cwd }),
    /RELEASE_TOOLING_STAND_IN_NPM_DIR is not set/,
  );
});

test('other programs are not the business of this guard', () => {
  assert.doesNotThrow(() => assertStandInNpmInTest('git', { env: { RELEASE_TOOLING_TEST: '1', PATH: '' } }));
});

test(
  'Windows: a stand-in without npm.cmd is skipped by cmd.exe, and the npm behind it is refused',
  { skip: process.platform !== 'win32' && 'cmd.exe resolution exists on Windows only' },
  (t) => {
    const standIn = directoryWithNpm(t, { cmd: false });
    const real = directoryWithNpm(t);
    const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
    const env = testEnv(standIn, [standIn, real]);
    assert.equal(path.dirname(resolveProgram('npm', { env, cwd })).toLowerCase(), real.toLowerCase());
    assert.throws(() => assertStandInNpmInTest('npm', { env, cwd }), /Refusing to start npm/);
    // What the tests now do: an npm.cmd next to the stand-in.
    addWindowsStandIn(path.join(standIn, 'npm'));
    assert.doesNotThrow(() => assertStandInNpmInTest('npm', { env, cwd }));
  },
);

test(
  'Windows: quotes and other extensions do not get a real npm past the guard',
  { skip: process.platform !== 'win32' && 'cmd.exe resolution exists on Windows only' },
  (t) => {
    const standIn = directoryWithNpm(t);
    const real = directoryWithNpm(t);
    fs.writeFileSync(path.join(real, 'npm.bat'), '@echo off\r\n');
    const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
    const env = testEnv(standIn, [standIn, real]);
    // (a) a path given in quotes, as a path with a space must be
    assert.throws(() => assertStandInNpmInTest(`"${path.join(real, 'npm.cmd')}"`, { env, cwd }), /Refusing to start/);
    assert.doesNotThrow(() => assertStandInNpmInTest(`"${path.join(standIn, 'npm.cmd')}"`, { env, cwd }));
    // (b) another extension of the same program
    assert.throws(() => assertStandInNpmInTest(path.join(real, 'npm.bat'), { env, cwd }), /Refusing to start/);
    assert.throws(() => assertStandInNpmInTest('npm.bat', { env: testEnv(standIn, [real, standIn]), cwd }), /Refusing to start/);
    // (c) a real npm in a quoted PATH entry in front of the stand-in
    const quotedFirst = { ...env, PATH: [`"${real}"`, standIn].join(path.delimiter) };
    assert.throws(() => assertStandInNpmInTest('npm', { env: quotedFirst, cwd }), /Refusing to start/);
  },
);

test(
  'outside Windows: a stand-in that may not be executed is skipped by the system, and the npm behind it is refused',
  { skip: process.platform === 'win32' && 'execute rights do not decide on Windows' },
  (t) => {
    const standIn = directoryWithNpm(t);
    fs.chmodSync(path.join(standIn, 'npm'), 0o644);
    const real = directoryWithNpm(t);
    const cwd = temporaryDirectory(t, 'stand-in-guard-cwd-');
    const env = testEnv(standIn, [standIn, real]);
    assert.equal(path.dirname(resolveProgram('npm', { env, cwd })), real);
    assert.throws(() => assertStandInNpmInTest('npm', { env, cwd }), /Refusing to start npm/);
  },
);

test('the environment a test hands to a release script carries no registry and no credential of the shell', (t) => {
  const standIn = directoryWithNpm(t);
  const env = standInEnv(standIn, {
    Path: '/somewhere',
    KEPT: 'yes',
    NODE_AUTH_TOKEN: 'real-looking',
    NPM_TOKEN: 'real-looking',
    npm_config_registry: 'https://registry.example.invalid/',
    'npm_config_@scope:registry': 'https://registry.example.invalid/',
    'npm_config_//registry.example.invalid/:_authToken': 'real-looking',
  });
  assert.equal(env.npm_config_registry, DEAD_REGISTRY);
  assert.equal(env.KEPT, 'yes');
  for (const name of ['NODE_AUTH_TOKEN', 'NPM_TOKEN', 'npm_config_@scope:registry', 'npm_config_//registry.example.invalid/:_authToken', 'Path']) {
    assert.ok(!(name in env), `${name} must not be handed on`);
  }
  assert.equal(Object.keys(env).filter((key) => key.toLowerCase() === 'path').length, 1);
  assert.ok(env.PATH.startsWith(standIn + path.delimiter));
  assert.equal(fs.readFileSync(env.npm_config_userconfig, 'utf8'), '');
  assert.equal(fs.readFileSync(env.npm_config_globalconfig, 'utf8'), '');
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig);
  assert.equal(env.RELEASE_TOOLING_STAND_IN_NPM_DIR, standIn);
});

test('a child process really receives that environment, whatever the spelling in the shell', (t) => {
  const standIn = directoryWithNpm(t);
  const env = standInEnv(standIn, {
    ...process.env,
    NPM_CONFIG_REGISTRY: 'https://registry.example.invalid/',
    NPM_CONFIG_USERCONFIG: path.join(standIn, 'the-real-user-npmrc'),
    NPM_CONFIG_GLOBALCONFIG: path.join(standIn, 'the-real-global-npmrc'),
    'NPM_CONFIG_@SCOPE:REGISTRY': 'https://registry.example.invalid/',
    NODE_AUTH_TOKEN: 'real-looking',
    Npm_Token: 'real-looking',
  });
  // A node child, never npm: it only reports what it was given.
  const child = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(Object.entries(process.env).filter(([k]) => /npm|token|release_tooling/i.test(k))))'],
    { env, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  const received = Object.fromEntries(JSON.parse(child.stdout).map(([key, value]) => [key.toLowerCase(), value]));
  assert.equal(received.npm_config_registry, DEAD_REGISTRY);
  assert.equal(received.npm_config_userconfig, path.join(standIn, 'empty-npmrc'));
  assert.equal(received.npm_config_globalconfig, path.join(standIn, 'empty-global-npmrc'));
  assert.equal(received['npm_config_@scope:registry'], undefined);
  assert.equal(received.node_auth_token, undefined);
  assert.equal(received.npm_token, undefined);
  assert.equal(received.release_tooling_stand_in_npm_dir, standIn);
});
