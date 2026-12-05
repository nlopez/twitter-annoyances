// Serve this checkout's userscript and filter list on localhost, uncached, so
// Violentmonkey can install the script and track edits to it.
//
//   node dev/serve.mjs              start in the background (or reuse), print the install link
//   node dev/serve.mjs --replace    take the port over from another checkout's server
//   node dev/serve.mjs stop         stop the server on the port
//   node dev/serve.mjs --port <n>   use another port (default 8765)
//
// Violentmonkey tracks the URL, not the checkout, so the port serves one
// checkout at a time; the link stays the same across worktrees.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PORT = 8765;
const FILES = {
  '/twitter-annoyances.user.js': 'text/javascript; charset=utf-8',
  '/ublock-filters.txt': 'text/plain; charset=utf-8',
};
const INFO_PATH = '/__serve';

export const scriptUrl = (port = DEFAULT_PORT) => `http://localhost:${port}/twitter-annoyances.user.js`;

const versionOf = (root) => readFileSync(join(root, 'twitter-annoyances.user.js'), 'utf8').match(/@version\s+(\S+)/)?.[1] ?? '?';

// What is on the port: null if nothing, { root, pid } for one of these
// servers, or { root: null } for anything else.
const probe = async (port) => {
  try {
    const res = await fetch(`http://localhost:${port}${INFO_PATH}`);
    if (!res.ok) return { root: null };
    return await res.json();
  } catch (err) {
    return err.cause?.code === 'ECONNREFUSED' ? null : { root: null };
  }
};

const waitFor = async (check, what) => {
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (await check()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const stopServer = async (port) => {
  const running = await probe(port);
  if (!running) return 'nothing is serving';
  if (!running.pid) throw new Error(`port ${port} is taken by something other than dev/serve.mjs`);
  process.kill(running.pid);
  await waitFor(async () => !(await probe(port)), 'the server to stop');
  return `stopped the server for ${running.root}`;
};

// Start a server for this checkout unless one is already running. Throws if
// the port serves another checkout, unless replace is set.
export const ensureServer = async ({ port = DEFAULT_PORT, replace = false } = {}) => {
  const running = await probe(port);
  if (running?.root === ROOT) return scriptUrl(port);
  if (running) {
    if (!running.pid) throw new Error(`port ${port} is taken by something other than dev/serve.mjs; stop it or pass --port`);
    if (!replace) throw new Error(`port ${port} is serving ${running.root}; run \`node dev/serve.mjs --replace\` from ${ROOT} to take it over`);
    await stopServer(port);
  }
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'foreground', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  await waitFor(async () => (await probe(port))?.root === ROOT, 'the server to start');
  return scriptUrl(port);
};

const serve = (port) => {
  createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    res.setHeader('Cache-Control', 'no-store');
    if (path === INFO_PATH) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ root: ROOT, pid: process.pid }));
      return;
    }
    if (!Object.hasOwn(FILES, path)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = readFileSync(join(ROOT, path));
      res.writeHead(200, { 'Content-Type': FILES[path] });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(port, 'localhost');
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const portArg = args.indexOf('--port');
  const port = portArg >= 0 ? Number(args[portArg + 1]) : DEFAULT_PORT;
  try {
    if (args.includes('foreground')) {
      serve(port);
    } else if (args.includes('stop')) {
      console.log(await stopServer(port));
    } else {
      const url = await ensureServer({ port, replace: args.includes('--replace') });
      console.log(`serving ${versionOf(ROOT)} from ${ROOT}`);
      console.log(`install: ${url}`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
