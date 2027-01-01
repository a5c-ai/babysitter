# Stand-in packages for the sibling tests of the release verifier

A release publishes all packages of the tree together. The verifier therefore installs a package
together with the packages of the same tree it depends on, from the tarballs of the same run.
These stand-ins prove that; `scripts/__tests__/verify-release-artifacts-siblings.test.mjs` uses them
with a stand-in registry on 127.0.0.1.

| Directory | Role |
|---|---|
| `provider` | the sibling as it is in the tree: it has `new-feature.js` |
| `provider-published` | the same name and version as the registry has it: no `new-feature.js` |
| `consumer` | declares the provider and needs `new-feature.js` |
| `consumer-peer` | names the provider as a peer dependency and needs `new-feature.js` |
| `bridge` | exists in the registry only; it depends on the provider |
| `consumer-through-outside` | declares only the bridge, so the provider is not among its declared siblings |
| `undeclared` | imports the provider without declaring it |
