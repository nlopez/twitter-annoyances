// Stock Firefox with Violentmonkey, for testing the script the way it runs
// for real (including Violentmonkey's content-mode fallback on x.com).
//
//   node dev/firefox.mjs login          open the profile without automation, to log in to x.com
//   node dev/firefox.mjs start          launch Firefox (and dev/serve.mjs)
//   node dev/firefox.mjs install        install the script into Violentmonkey, tracking edits
//   node dev/firefox.mjs run <file>     run <file>'s default export: async ({ browser, page }) => result
//   node dev/firefox.mjs stop           quit Firefox
//
// State lives in .dev/: the Violentmonkey xpi and a persistent profile, so
// the x.com login and the installed script survive restarts.

import { spawn } from 'node:child_process';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { ensureServer, scriptUrl } from './serve.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE = join(ROOT, '.dev');
const PROFILE = join(STATE, 'firefox-profile');
const XPI = join(STATE, 'violentmonkey.xpi');
const XPI_URL = 'https://addons.mozilla.org/firefox/downloads/latest/violentmonkey/latest.xpi';
const VM_ID = '{aecec67f-0d10-4fa7-b7c7-609a2db280cf}';
// Fixed so Violentmonkey's pages have a stable moz-extension:// origin.
const VM_UUID = '4b0f5bd5-4a49-4d0e-9f53-2b7a1f0c9e11';
const FIREFOX = process.env.FIREFOX ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
const BIDI_PORT = 9223;
const BIDI_URL = `http://127.0.0.1:${BIDI_PORT}/`;
const SCRIPT_URL = scriptUrl();

const PREFS = {
  // Enable extensions dropped into the profile's extensions/ directory.
  'extensions.autoDisableScopes': 0,
  'extensions.enabledScopes': 15,
  'extensions.webextensions.uuids': JSON.stringify({ [VM_ID]: VM_UUID }),
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'browser.aboutwelcome.enabled': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'app.update.disabledForTesting': true,
  'remote.active-protocols': 1,
};

const isUp = async (url) => {
  try {
    await fetch(url, { method: 'HEAD' });
    return true;
  } catch {
    return false;
  }
};

const waitFor = async (check, what, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    if (await check()) return;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const connect = () =>
  puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${BIDI_PORT}/session`, protocol: 'webDriverBiDi' });

const start = async () => {
  mkdirSync(join(PROFILE, 'extensions'), { recursive: true });
  if (!existsSync(XPI)) {
    const res = await fetch(XPI_URL);
    if (!res.ok) throw new Error(`downloading Violentmonkey: HTTP ${res.status}`);
    await pipeline(res.body, createWriteStream(XPI));
  }
  copyFileSync(XPI, join(PROFILE, 'extensions', `${VM_ID}.xpi`));
  // Firefox's add-on startup cache holds absolute paths. In a profile copied
  // from another checkout they point there, and Firefox then leaves
  // Violentmonkey stopped until the next launch, so the script URL opens as
  // plain text instead of in the installer. Firefox rebuilds the cache.
  rmSync(join(PROFILE, 'addonStartup.json.lz4'), { force: true });
  writeFileSync(
    join(PROFILE, 'user.js'),
    Object.entries(PREFS)
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join('\n') + '\n',
  );

  await ensureServer();

  if (await isUp(BIDI_URL)) return 'already running';
  spawn(FIREFOX, ['--profile', PROFILE, '--no-remote', '--remote-debugging-port', String(BIDI_PORT), 'https://x.com/home'], {
    detached: true,
    stdio: 'ignore',
    // Lets `install` click buttons in Violentmonkey's installer page.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  }).unref();
  await waitFor(() => isUp(BIDI_URL), 'Firefox');
  return 'started';
};

// x.com's login screens the browser for automation and refuses one driven
// over the remote protocol ("We've temporarily limited your login"). So log
// in with the same profile started normally; the session cookies then carry
// over to `start`. Quit this Firefox before running `start`.
const login = async () => {
  if (await isUp(BIDI_URL)) throw new Error('the automated Firefox is running; run `stop` first');
  mkdirSync(PROFILE, { recursive: true });
  spawn(FIREFOX, ['--profile', PROFILE, '--no-remote', 'https://x.com/i/flow/login'], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  return 'log in, then quit Firefox and run `start`';
};

// Open the script URL; Violentmonkey intercepts it and opens its installer
// in a new tab. A connection only sees tabs that existed when it connected,
// so look for the installer with a fresh connection each time.
const findInstaller = async () => {
  const browser = await connect();
  const page = (await browser.pages()).find((p) => p.url().startsWith(`moz-extension://${VM_UUID}/confirm/`));
  if (page) return { browser, page };
  await browser.disconnect();
  return null;
};

const install = async () => {
  let found = await findInstaller();
  if (!found) {
    const browser = await connect();
    const page = await browser.newPage();
    await page.goto(SCRIPT_URL).catch(() => {});
    await browser.disconnect();
    await waitFor(async () => (found = await findInstaller()), 'the Violentmonkey installer', 30000);
  }
  const { browser, page } = found;
  let result;
  try {
    // Violentmonkey 2.50's installer: tick "Reload tab", then "Track external edits".
    result = await page.evaluate(async () => {
      const deadline = Date.now() + 15000;
      const find = (re) => [...document.querySelectorAll('button, label')].find((el) => re.test(el.textContent));
      while (!find(/track external edits/i) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      const reload = find(/reload tab/i)?.querySelector('input[type=checkbox]');
      if (reload && !reload.checked) reload.click();
      const track = find(/track external edits/i);
      if (!track) return `no "Track external edits" button; page text: ${document.body.innerText.slice(0, 300)}`;
      track.click();
      return 'tracking';
    });
  } finally {
    await browser.disconnect();
  }
  await tidyTabs();
  return result;
};

const isX = (url) => /^https:\/\/(x|twitter)\.com\//.test(url);

// The installer tab has to stay open (closing it stops tracking), but the
// tab opened to load the script URL is left over once Violentmonkey has
// taken it to its installer, and the installer is left in front. Close the
// leftover and put x.com back in front.
const tidyTabs = async () => {
  const browser = await connect();
  try {
    // (The remote protocol also lists an about:blank context that isn't a
    // tab and can't be closed; closing it is a harmless no-op.)
    for (const p of await browser.pages()) {
      const url = p.url();
      if (url === SCRIPT_URL || url === 'about:blank') await p.close().catch(() => {});
    }
    const x = (await browser.pages()).find((p) => isX(p.url()));
    await x?.bringToFront();
  } finally {
    await browser.disconnect();
  }
};

const run = async (file) => {
  const fn = (await import(pathToFileURL(resolve(file)).href)).default;
  const browser = await connect();
  try {
    const pages = await browser.pages();
    const page = pages.find((p) => isX(p.url())) ?? pages[0] ?? (await browser.newPage());
    // A background tab gets no animation frames, which stalls the script.
    await page.bringToFront();
    return await fn({ browser, page });
  } finally {
    await browser.disconnect();
  }
};

const stop = async () => {
  const browser = await connect();
  await browser.close();
  return 'stopped';
};

const [cmd, arg] = process.argv.slice(2);
const commands = { login, start, install, run: () => run(arg), stop };
if (!commands[cmd]) {
  console.error('usage: node dev/firefox.mjs login | start | install | run <file> | stop');
  process.exit(2);
}
const result = await commands[cmd]();
console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
process.exit(0);
