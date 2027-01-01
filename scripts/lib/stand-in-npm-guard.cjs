'use strict';

/**
 * A release script started by a test must never start the real npm.
 *
 * The tests of the release scripts put a stand-in `npm` first on PATH. On
 * Windows the scripts start npm through cmd.exe, which does not run a file
 * named `npm` without an extension, so a stand-in needs an `npm.cmd` next to
 * it or cmd.exe goes on along PATH.
 *
 * In a test environment this guard resolves the program the way the platform
 * will and refuses anything that does not lie in the directory the test
 * declared for its stand-in. It does not look at the registry on purpose: a
 * registry named in `publishConfig` or by `--registry` beats the environment,
 * so the only safe rule is that no real npm starts at all.
 *
 * Outside a test environment it does nothing.
 */

const fs = require('node:fs');
const path = require('node:path');

const STAND_IN_DIR_VARIABLE = 'RELEASE_TOOLING_STAND_IN_NPM_DIR';
const TEST_VARIABLE = 'RELEASE_TOOLING_TEST';

function readVariable(env, name, platform) {
  if (platform !== 'win32') return env[name];
  const wanted = name.toLowerCase();
  let value;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted && env[key] !== undefined) value = env[key];
  }
  return value;
}

/** `node --test` sets NODE_TEST_CONTEXT for every test file; children inherit it. */
function inTestEnvironment(env = process.env) {
  return Boolean(env.NODE_TEST_CONTEXT) || env[TEST_VARIABLE] === '1';
}

/** cmd.exe takes surrounding quotes off a command and off a PATH entry; so must we. */
function unquote(value) {
  const text = String(value).trim();
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

/** Anything whose name without its extension is `npm`: npm, npm.cmd, npm.bat, npm.exe, npm.ps1. */
function isNpm(command) {
  const base = unquote(command).split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.[^.]*$/, '') === 'npm';
}

/**
 * A file the platform would start. Outside Windows that needs the execute
 * right: a plain spawn goes on along PATH past a file it may not execute, so a
 * stand-in without that right would be skipped and the npm behind it started.
 */
function isStartable(candidate, platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The file the platform would start for `command`: on Windows through
 * cmd.exe (current directory first, then PATH, each with PATHEXT and never a
 * name without an extension); elsewhere the first executable entry on PATH.
 */
function resolveProgram(command, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const name = platform === 'win32' ? unquote(command) : String(command);
  const hasDirectory = /[\\/]/.test(name);
  const directories = hasDirectory
    ? ['']
    : [
        ...(platform === 'win32' ? [cwd] : []),
        ...String(readVariable(env, 'PATH', platform) || '')
          .split(delimiter)
          .map((entry) => (platform === 'win32' ? unquote(entry) : entry))
          .filter(Boolean),
      ];
  let extensions = [''];
  if (platform === 'win32') {
    const listed = String(readVariable(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .filter(Boolean);
    extensions = pathApi.extname(name) ? ['', ...listed] : listed;
  }
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = directory
        ? pathApi.join(directory, name + extension)
        : pathApi.resolve(cwd, name + extension);
      if (isStartable(candidate, platform)) return candidate;
    }
  }
  return null;
}

function sameDirectory(left, right, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const a = pathApi.resolve(left);
  const b = pathApi.resolve(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * @throws in a test environment, when `command` is npm and is not the test's
 *   stand-in.
 */
function assertStandInNpmInTest(command, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  if (!inTestEnvironment(env)) return;
  if (!isNpm(command)) return;
  const standInDirectory = readVariable(env, STAND_IN_DIR_VARIABLE, platform);
  const resolved = resolveProgram(command, { env, platform, cwd });
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (standInDirectory && resolved && sameDirectory(pathApi.dirname(resolved), standInDirectory, platform)) {
    return;
  }
  throw new Error(
    `Refusing to start ${command} in a test environment: it resolves to ${resolved || 'nothing'}, ` +
      (standInDirectory
        ? `not to the test's stand-in in ${standInDirectory}. `
        : `and ${STAND_IN_DIR_VARIABLE} is not set. `) +
      'A test of the release scripts must never start the real npm, because a real npm can reach a real registry.',
  );
}

module.exports = {
  STAND_IN_DIR_VARIABLE,
  TEST_VARIABLE,
  assertStandInNpmInTest,
  inTestEnvironment,
  resolveProgram,
};
