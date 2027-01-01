/**
 * Shared by the tests that put a stand-in `npm` on PATH.
 *
 * Two things the stand-in alone does not give:
 *
 * 1. Windows. The release scripts start npm through cmd.exe there, and cmd.exe
 *    does not run a file named `npm` without an extension; it would go on along
 *    PATH to another `npm.cmd`. `addWindowsStandIn` writes an
 *    `npm.cmd` next to the stand-in that hands over to it, so the stand-in
 *    directory answers on Windows too.
 * 2. A second line of defence. `standInEnv` returns the complete environment
 *    for the child: the surrounding one without PATH, tokens, and every npm
 *    registry, credential and configuration-file variable in any spelling, plus
 *    a registry on 127.0.0.1 where nothing listens and empty user and global
 *    configuration files. A real npm finds no registry and no credential from
 *    the shell or the user there. A registry named in publishConfig, by
 *    --registry or in a project .npmrc still beats it, which is why the guard
 *    exists: the environment also declares the stand-in directory, and
 *    scripts/lib/stand-in-npm-guard.cjs checks it before a release script
 *    starts npm.
 *
 * Use it alone as the child's environment, never spread over process.env: on
 * Windows two names that differ only in case are one variable, and a name in
 * capitals from the shell (NPM_CONFIG_REGISTRY, NPM_CONFIG_USERCONFIG) would
 * win over the one set here.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The discard port: nothing listens there, so a request is refused at once. */
export const DEAD_REGISTRY = 'http://127.0.0.1:9/';

const DROPPED = new Set([
  'node_auth_token',
  'npm_token',
  'npm_auth_token',
  'npm_config_userconfig',
  'npm_config_globalconfig',
  'release_tooling_test',
  'release_tooling_stand_in_npm_dir',
]);

export function addWindowsStandIn(standInPath) {
  const firstLine = fs.readFileSync(standInPath, 'utf8').split('\n', 1)[0];
  const interpreter = /\bnode\b/.test(firstLine) ? `"${process.execPath}"` : 'sh';
  fs.writeFileSync(
    `${standInPath}.cmd`,
    ['@echo off', `${interpreter} "%~dp0${path.basename(standInPath)}" %*`, 'exit /b %ERRORLEVEL%', ''].join('\r\n'),
  );
}

export function standInEnv(standInDirectory, base = process.env) {
  const emptyConfig = path.join(standInDirectory, 'empty-npmrc');
  // Two files: npm refuses to load one file as both the user and the global configuration.
  const emptyGlobalConfig = path.join(standInDirectory, 'empty-global-npmrc');
  fs.writeFileSync(emptyConfig, '');
  fs.writeFileSync(emptyGlobalConfig, '');
  const env = {};
  let basePath = '';
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'path') {
      basePath = value || basePath;
      continue;
    }
    if (DROPPED.has(lower)) continue;
    // A registry or a credential handed in through the environment
    // (npm_config_registry, npm_config_@scope:registry, npm_config_//host/:_authToken).
    if (lower.startsWith('npm_config_') && (lower.endsWith('registry') || lower.includes('_auth'))) continue;
    env[key] = value;
  }
  return {
    ...env,
    PATH: `${standInDirectory}${path.delimiter}${basePath}`,
    RELEASE_TOOLING_TEST: '1',
    RELEASE_TOOLING_STAND_IN_NPM_DIR: standInDirectory,
    npm_config_registry: DEAD_REGISTRY,
    npm_config_userconfig: emptyConfig,
    npm_config_globalconfig: emptyGlobalConfig,
  };
}
