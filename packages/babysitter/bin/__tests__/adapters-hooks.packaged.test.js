/**
 * #2119 — the documented install must put `adapters-hooks` on PATH.
 *
 * Every generated harness plugin calls the bare `adapters-hooks` command for
 * each hook event. npm links only the bins of the package that was named in
 * `npm install -g`, never those of its dependencies, and the documented
 * install names this metapackage. Until it declared the command itself, every
 * plugin hook of a documented install failed with "adapters-hooks: not found".
 *
 * Like the exit-code gate next to it, this verifies the CONSUMER ARTIFACT:
 *
 *   1. `npm pack --ignore-scripts` builds the tarball the publish helper ships.
 *   2. The packed manifest must declare both commands and ship both files.
 *   3. npm itself installs the package globally into a temporary prefix
 *      (`npm install -g --prefix <tmp>`), so the commands are linked by npm's
 *      own rules, not by this test.
 *   4. Both linked commands are started as a user would start them.
 *
 * Two deliberate stand-ins keep it offline and deterministic:
 *
 *   - The tarball npm installs is a twin of the packed one whose
 *     `dependencies` are emptied (the real ones need the registry). Its `bin`
 *     map and its files are the packed ones, byte for byte.
 *   - @a5c-ai/babysitter-sdk is a stub placed where npm would have put it. It
 *     records argv and stdin and exits with a chosen code, because this gate
 *     asserts the SHIM CONTRACT (is the command linked, and does it hand
 *     arguments, input and exit code through?), not the hooks CLI.
 *
 * Never publishes and never reads or changes the npm registry.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { after, before, describe, it } = require("node:test");

const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");
const NPM_TIMEOUT_MS = 5 * 60 * 1000;
const RUN_TIMEOUT_MS = 60 * 1000;
const IS_WINDOWS = process.platform === "win32";

const tempDirs = [];
/** @type {{ prefix: string, packageDir: string, manifest: Record<string, unknown> } | null} */
let installed = null;

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function npm(args, cwd) {
  const result = spawnSync("npm", args, {
    cwd,
    encoding: "utf8",
    timeout: NPM_TIMEOUT_MS,
    shell: IS_WINDOWS,
  });
  assert.equal(
    result.status,
    0,
    `npm ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function packInto(sourceDir, label) {
  const packDir = makeTempDir(`babysitter-hooks-${label}-`);
  npm(["pack", "--ignore-scripts", "--pack-destination", packDir], sourceDir);
  const tarballs = fs.readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 1, `expected one tarball in ${packDir}, found: ${tarballs.join(", ") || "none"}`);
  return path.join(packDir, tarballs[0]);
}

function extract(tarball) {
  const extractDir = makeTempDir("babysitter-hooks-tarball-");
  // Only relative names reach tar: GNU tar reads a Windows drive path
  // ("D:\...") as a remote host or cannot open it, bsdtar accepts both.
  const archive = path.join(extractDir, "package.tgz");
  fs.copyFileSync(tarball, archive);
  const untar = spawnSync("tar", ["-xzf", "package.tgz"], {
    cwd: extractDir,
    encoding: "utf8",
    timeout: NPM_TIMEOUT_MS,
  });
  fs.rmSync(archive, { force: true });
  assert.equal(untar.status, 0, `extracting ${tarball} failed (status ${untar.status}):\n${untar.stderr}`);
  const root = path.join(extractDir, "package");
  assert.ok(fs.existsSync(root), `tarball has no package/ root at ${root}`);
  return root;
}

/** Where npm links the commands of a global install, and where it puts the package. */
function globalLayout(prefix) {
  return IS_WINDOWS
    ? { binDir: prefix, modulesDir: path.join(prefix, "node_modules") }
    : { binDir: path.join(prefix, "bin"), modulesDir: path.join(prefix, "lib", "node_modules") };
}

function linkedCommand(name) {
  const { binDir } = globalLayout(installed.prefix);
  return path.join(binDir, IS_WINDOWS ? `${name}.cmd` : name);
}

const STUB_SDK_MAIN = `"use strict";
function createBabysitterCli() {
  return {
    async run(argv = process.argv.slice(2)) {
      process.stdout.write("stub-sdk:argv:" + JSON.stringify(argv) + "\\n");
      return 0;
    },
  };
}
module.exports = { createBabysitterCli };
`;

// Stands in for @a5c-ai/babysitter-sdk/dist/cli/adaptersHooksBin.js: like the
// real one it acts when it is loaded and ends the process itself.
const STUB_SDK_HOOKS_BIN = `"use strict";
const fs = require("node:fs");
let input = "";
try { input = fs.readFileSync(0, "utf8"); } catch { input = ""; }
process.stdout.write("stub-hooks:argv:" + JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write("stub-hooks:stdin:" + input + "\\n");
process.exit(Number(process.env.BABYSITTER_HOOKS_TEST_EXIT || 0));
`;

/** @param {{ hooksBin: boolean }} options */
function placeStubSdk(options) {
  const sdkDir = path.join(installed.packageDir, "node_modules", "@a5c-ai", "babysitter-sdk");
  fs.rmSync(sdkDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(sdkDir, "dist", "cli"), { recursive: true });
  fs.writeFileSync(
    path.join(sdkDir, "package.json"),
    `${JSON.stringify({ name: "@a5c-ai/babysitter-sdk", version: "0.0.0-stub", main: "dist/index.js" }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(sdkDir, "dist", "cli", "main.js"), STUB_SDK_MAIN);
  if (options.hooksBin) {
    fs.writeFileSync(path.join(sdkDir, "dist", "cli", "adaptersHooksBin.js"), STUB_SDK_HOOKS_BIN);
  }
}

/** @param {{ argv?: string[], input?: string, exitCode?: number }} [options] */
function runLinked(name, options = {}) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_DEBUG;
  delete env.BABYSITTER_HOOKS_TEST_EXIT;
  delete env.BABYSITTER_SDK_VERSION;
  if (options.exitCode != null) env.BABYSITTER_HOOKS_TEST_EXIT = String(options.exitCode);
  const command = linkedCommand(name);
  return spawnSync(IS_WINDOWS ? `"${command}"` : command, options.argv ?? [], {
    cwd: installed.prefix,
    encoding: "utf8",
    env,
    input: options.input ?? "",
    timeout: RUN_TIMEOUT_MS,
    shell: IS_WINDOWS,
  });
}

before(() => {
  const packedRoot = extract(packInto(PACKAGE_ROOT, "pack"));
  const manifestPath = path.join(packedRoot, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  // The offline twin: same files, same bin map, no registry dependencies.
  fs.writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, dependencies: {} }, null, 2)}\n`);
  const twinTarball = packInto(packedRoot, "twin");

  const prefix = makeTempDir("babysitter-hooks-prefix-");
  npm(
    ["install", "-g", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", "--offline", twinTarball],
    prefix,
  );
  installed = {
    prefix,
    packageDir: path.join(globalLayout(prefix).modulesDir, "@a5c-ai", "babysitter"),
    manifest,
  };
});

after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@a5c-ai/babysitter packed artifact — the documented install links adapters-hooks (#2119)", () => {
  it("declares both commands in the packed manifest and ships both files", () => {
    assert.deepEqual(installed.manifest.bin, {
      babysitter: "bin/babysitter.js",
      "adapters-hooks": "bin/adapters-hooks.js",
    });
    for (const file of Object.values(installed.manifest.bin)) {
      assert.ok(fs.existsSync(path.join(installed.packageDir, file)), `installed package is missing ${file}`);
    }
  });

  it("depends on the SDK that owns the real adapters-hooks shim", () => {
    assert.ok(
      installed.manifest.dependencies["@a5c-ai/babysitter-sdk"],
      "the metapackage must depend on @a5c-ai/babysitter-sdk, which provides dist/cli/adaptersHooksBin.js",
    );
  });

  it("npm links both commands when the package is installed globally", () => {
    for (const name of ["babysitter", "adapters-hooks"]) {
      assert.ok(fs.existsSync(linkedCommand(name)), `npm did not link ${name} (expected ${linkedCommand(name)})`);
    }
  });

  it("the linked babysitter command still runs", () => {
    placeStubSdk({ hooksBin: true });
    const result = runLinked("babysitter", { argv: ["--version"] });
    assert.equal(result.status, 0, `stderr:\n${result.stderr}`);
    assert.match(result.stdout, /stub-sdk:argv:\["--version"\]/);
  });

  it("the linked adapters-hooks command hands arguments and standard input to the SDK shim", () => {
    placeStubSdk({ hooksBin: true });
    const result = runLinked("adapters-hooks", {
      argv: ["invoke", "--adapter", "claude", "--json"],
      input: "hook-event-payload",
    });
    assert.equal(result.status, 0, `stderr:\n${result.stderr}`);
    assert.match(result.stdout, /stub-hooks:argv:\["invoke","--adapter","claude","--json"\]/);
    assert.match(result.stdout, /stub-hooks:stdin:hook-event-payload/);
  });

  it("the linked adapters-hooks command exits with the exit code of the hooks CLI", () => {
    placeStubSdk({ hooksBin: true });
    const result = runLinked("adapters-hooks", { argv: ["invoke"], exitCode: 3 });
    assert.equal(result.status, 3, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });

  it("says how to repair the install when the SDK has no adapters-hooks shim", () => {
    placeStubSdk({ hooksBin: false });
    const result = runLinked("adapters-hooks", { argv: ["--help"] });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unable to load the adapters-hooks command from @a5c-ai\/babysitter-sdk/);
    assert.match(result.stderr, /npm i -g @a5c-ai\/babysitter-sdk@latest/);
    assert.doesNotMatch(result.stderr, /node:internal\/modules\/cjs\/loader/);
  });
});
