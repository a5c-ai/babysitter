#!/usr/bin/env node
"use strict";

// `adapters-hooks` for people who installed the metapackage.
//
// Every generated harness plugin (babysitter-claude and the others) writes a
// hooks.json that calls the bare `adapters-hooks` command for each hook event.
// The real program lives in @a5c-ai/hooks-adapter-cli, and @a5c-ai/babysitter-sdk
// re-exposes it as one of its own bins (dist/cli/adaptersHooksBin.js).
//
// npm links only the bins of the package that was NAMED in `npm install -g`,
// never those of its dependencies. The documented install names this
// metapackage, so without an entry of its own `adapters-hooks` was never on
// PATH and every plugin hook failed with "adapters-hooks: not found" (#2119).
//
// This file adds nothing of its own: it loads the SDK's shim, which resolves
// the real CLI, runs it with the same arguments and standard streams, and
// exits with its exit code.
try {
  require("@a5c-ai/babysitter-sdk/dist/cli/adaptersHooksBin.js");
} catch (error) {
  const missingSdkShim = error
    && error.code === "MODULE_NOT_FOUND"
    && String(error.message || "").includes("@a5c-ai/babysitter-sdk/dist/cli/adaptersHooksBin.js");
  if (missingSdkShim) {
    const version = process.env.BABYSITTER_SDK_VERSION || "latest";
    console.error("Unable to load the adapters-hooks command from @a5c-ai/babysitter-sdk.");
    console.error("");
    console.error("The global `adapters-hooks` shim is installed, but its SDK target is missing.");
    console.error("Repair the global install, then validate it:");
    console.error(`  npm rm -g @a5c-ai/babysitter @a5c-ai/babysitter-sdk`);
    console.error(`  npm i -g @a5c-ai/babysitter-sdk@${version}`);
    console.error("  adapters-hooks --help");
    process.exit(1);
  }
  throw error;
}
