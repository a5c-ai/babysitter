#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

const args = new Set(process.argv.slice(2));

// `--help`/`--version` used to fall through and START the server, so
// `kradle-server --help` bound a port and hung until the caller timed it out
// (found by the FIX-011 packed-artifact bin smoke test). Both flags answer on
// stdout and exit 0 without opening a socket.
if (args.has('--help') || args.has('-h')) {
  console.log(
    `Usage: kradle-server [--port=<port>]\n` +
      `\n` +
      `Starts the Kradle Kubernetes-API HTTP server.\n` +
      `\n` +
      `Options:\n` +
      `  --port=<port>   Listen port (default: $PORT, otherwise 3080)\n` +
      `  -h, --help      Show this message and exit\n` +
      `  -v, --version   Print the package version and exit\n` +
      `\n` +
      `Once listening, a single JSON line describing the bound port, mode and\n` +
      `endpoints is written to stdout.`,
  );
  process.exit(0);
}

if (args.has('--version') || args.has('-v')) {
  const packageInfo = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(packageInfo.version);
  process.exit(0);
}

const { createKradleHttpServer } = await import('../src/http-server.js');
const {
  createGiteaService,
  reconcileRepositories,
  listResource,
} = await import('../src/index.js');

const portArg = process.argv.find((arg) => arg.startsWith('--port='));
const port = Number(portArg?.split('=')[1] || process.env.PORT || 3080);
const server = createKradleHttpServer();
server.listen(port, () => {
  console.log(JSON.stringify({
    status: 'listening',
    port,
    mode: 'kubernetes-api',
    endpoints: ['/healthz', '/api/controller', '/api/controller/resources', '/api/repositories', '/api/watch/*', '/api/git-proxy']
  }));
});

// Opt-in self-heal loop: periodically ensure every Repository CRD has a backing
// Gitea repo. Off unless KRADLE_REPO_RECONCILE_INTERVAL_MS > 0. Best-effort — a
// failed pass logs and retries on the next tick; it never crashes the server.
const reconcileIntervalMs = Number(process.env.KRADLE_REPO_RECONCILE_INTERVAL_MS || 0);
if (reconcileIntervalMs > 0) {
  const giteaService = createGiteaService();
  const runPass = async () => {
    try {
      // Cluster-wide: Repository CRDs live in per-org namespaces (kradle-org-<org>),
      // not the controllers' own namespace, so list across all namespaces.
      const list = await listResource('Repository', { allNamespaces: true });
      const repositories = Array.isArray(list) ? list : (list?.items || []);
      const summary = await reconcileRepositories(repositories, { giteaService, logger: console });
      if (summary.created || summary.failed) {
        console.log(JSON.stringify({ event: 'repository-reconcile', ...summary, errors: undefined, errorCount: summary.errors.length }));
      }
    } catch (err) {
      console.warn(`[kradle] repository reconcile pass failed: ${err.message}`);
    }
  };
  console.log(JSON.stringify({ status: 'repository-reconcile-loop', intervalMs: reconcileIntervalMs, enabled: Boolean(giteaService) }));
  const timer = setInterval(runPass, reconcileIntervalMs);
  timer.unref?.();
  runPass();
}
