// Push the local userscript into the homelab x.com proxy (the x-connector pod),
// which injects it into x.com pages on the devices it serves. The proxy reads
// this copy on every page load instead of the GitHub one, so a save shows up on
// the phone at the next reload.
//
//   node dev/mitmproxy-sync.mjs           push now, then again on every save
//   node dev/mitmproxy-sync.mjs --once    push once and exit
//   node dev/mitmproxy-sync.mjs --stop    remove the copy, so the proxy uses GitHub again
//
// Uses the current kubectl context, or X_CONNECTOR_CONTEXT when set (e.g. one
// that may exec into pods). The copy is lost when the pod restarts.

import { spawn } from 'node:child_process';
import { readFileSync, watch } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'twitter-annoyances.user.js');
const NAMESPACE = 'x-connector';
const POD = process.env.X_CONNECTOR_POD ?? 'x-connector-0';
const CONTAINER = 'mitmproxy';
const TARGET = '/dev-userscript/twitter-annoyances.user.js';
const CONTEXT = process.env.X_CONNECTOR_CONTEXT ? ['--context', process.env.X_CONNECTOR_CONTEXT] : [];

const podShell = (command, input) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(
      'kubectl',
      [...CONTEXT, 'exec', '-i', '-n', NAMESPACE, POD, '-c', CONTAINER, '--', 'sh', '-c', command],
      { stdio: ['pipe', 'inherit', 'inherit'] },
    );
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolvePromise() : reject(new Error(`kubectl exited ${code}`))));
    child.stdin.end(input ?? '');
  });

// Written to a temporary name and renamed, so the proxy never reads half a file.
const push = async () => {
  const source = readFileSync(SCRIPT, 'utf8');
  const version = source.match(/@version\s+(\S+)/)?.[1] ?? '?';
  await podShell(`cat > ${TARGET}.tmp && mv ${TARGET}.tmp ${TARGET}`, source);
  console.log(`${new Date().toLocaleTimeString()} pushed ${version} to ${POD}`);
};

const mode = process.argv[2];
if (mode === '--stop') {
  await podShell(`rm -f ${TARGET}`);
  console.log(`removed the copy from ${POD}; the proxy uses GitHub again`);
} else {
  await push();
  if (mode !== '--once') {
    // Watch the directory, since editors often save by replacing the file.
    let timer;
    watch(ROOT, (_, name) => {
      if (name !== basename(SCRIPT)) return;
      clearTimeout(timer);
      timer = setTimeout(() => push().catch((err) => console.error(err.message)), 200);
    });
    console.log(`watching ${basename(SCRIPT)}; Ctrl-C to stop (the pushed copy stays until --stop)`);
  }
}
