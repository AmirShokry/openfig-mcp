// Link mode (beta): work from a Figma link instead of a downloaded .fig. A browser window with its own
// profile (separate from the person's browsers) opens the link and runs Main menu > File > Save local copy,
// exactly as a person would; the downloaded .fig is checked and cached in the temp folder. Sign-in, in
// order: the session the profile already has; silent single sign-on with the work email (on managed work
// PCs the company's identity provider, e.g. Microsoft Entra, signs in without a prompt); a one-time
// visible sign-in. No Figma API, token or browser extension is used.
import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, copyFileSync, rmSync, statSync, unlinkSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, dirname, join, win32 } from 'path';
import { createRequire } from 'module';
import { inflateRawSync } from 'zlib';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- links

const UNSUPPORTED = {
  board: 'a FigJam board (openfig-mcp reads design files only)',
  slides: 'a Figma Slides deck (openfig-mcp reads design files only)',
  deck: 'a Figma Slides deck (openfig-mcp reads design files only)',
  site: 'a Figma Sites file (openfig-mcp reads design files only)',
  make: 'a Figma Make file (openfig-mcp reads design files only)',
  buzz: 'a Figma Buzz file (openfig-mcp reads design files only)',
};

/** An http(s) link, as opposed to a path. */
export const isLink = s => /^https?:\/\//i.test(String(s || '').trim());

export class LinkError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Parse a Figma link into { input, url, key, fileKey, branch, slug }, or throw a LinkError saying what to use instead. */
export function parseFigmaLink(input) {
  const raw = String(input || '').trim();
  const bad = msg => new LinkError('bad-link', msg);
  let u;
  try { u = new URL(raw); } catch { throw bad(`"${raw}" is not a valid link. Use the link of a Figma design file: https://www.figma.com/design/<file key>/<file name>.`); }
  if (!/^(www\.)?figma\.com$/i.test(u.hostname)) throw bad(`"${raw}" is not a Figma link. Use the link of a Figma design file: https://www.figma.com/design/<file key>/<file name>.`);
  const parts = u.pathname.split('/').filter(Boolean);
  const kind = (parts[0] || '').toLowerCase();
  if (kind === 'community') throw bad(`"${raw}" is a Figma Community page, not a file. Open it in Figma ("Open in Figma" makes a copy in your drafts) and use the link of that copy.`);
  if (UNSUPPORTED[kind]) throw bad(`"${raw}" is ${UNSUPPORTED[kind]}. Use the link of a Figma design file (https://www.figma.com/design/...).`);
  if (!['design', 'file', 'proto'].includes(kind)) throw bad(`"${raw}" is not a link to a Figma file. Use https://www.figma.com/design/<file key>/<file name>.`);
  const key = parts[1];
  if (!key || !/^[A-Za-z0-9]{10,64}$/.test(key)) throw bad(`"${raw}" has no valid file key. Copy the link from Figma (Share > Copy link).`);
  let branch = null, at = 2;
  if ((parts[2] || '').toLowerCase() === 'branch') {
    branch = parts[3];
    if (!branch || !/^[A-Za-z0-9]{10,64}$/.test(branch)) throw bad(`"${raw}" is a branch link without a valid branch key.`);
    at = 4;
  }
  const slug = parts[at] ? decodeURIComponent(parts[at]) : null;
  const path = `/design/${key}${branch ? `/branch/${branch}` : ''}${slug ? `/${encodeURIComponent(slug)}` : ''}`;
  return { input: raw, path, url: `https://www.figma.com${path}`, key: branch || key, fileKey: key, branch, slug };
}

// ---------------------------------------------------------------- .fig validation

/** meta.json of a .fig (a ZIP: canvas.fig, meta.json, images/). Returns { file_name, exported_at } or throws. */
export function readFigMeta(file) {
  const buf = readFileSync(file);
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error('not a .fig file (not a ZIP archive)');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('incomplete .fig file (the download did not finish)');
  const entries = new Map();
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0 && p + 46 <= buf.length; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged .fig file');
    const nlen = buf.readUInt16LE(p + 28);
    entries.set(buf.subarray(p + 46, p + 46 + nlen).toString('utf8'), { method: buf.readUInt16LE(p + 10), size: buf.readUInt32LE(p + 20), off: buf.readUInt32LE(p + 42) });
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  if (!entries.has('canvas.fig')) throw new Error('not a Figma design file (no canvas.fig inside)');
  const m = entries.get('meta.json');
  if (!m) return { file_name: null, exported_at: null };
  const start = m.off + 30 + buf.readUInt16LE(m.off + 26) + buf.readUInt16LE(m.off + 28);
  const data = buf.subarray(start, start + m.size);
  const meta = JSON.parse((m.method === 8 ? inflateRawSync(data) : data).toString('utf8'));
  return { file_name: meta.file_name ?? null, exported_at: meta.exported_at ?? null };
}

const safeName = s => String(s || 'figma-file').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '').slice(0, 120) || 'figma-file';

// ---------------------------------------------------------------- the machine

export const linksRoot = () => join(process.env.OPENFIG_MCP_EXPORT_DIR || join(tmpdir(), 'openfig-mcp'), 'figma-links');
export const profileRoot = () => process.env.OPENFIG_MCP_PROFILE_DIR || join(homedir(), '.openfig-mcp', 'browser-profile');

/** Installed Chromium-based browsers, best first (Edge first on Windows: built-in, and the best Microsoft Entra single sign-on). */
export function installedBrowsers({ platform = process.platform, env = process.env, exists = existsSync, run = spawnSync } = {}) {
  const pf = [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.LOCALAPPDATA || ''].filter(Boolean);
  const list = platform === 'win32'
    ? [['Microsoft Edge', 'Microsoft\\Edge\\Application\\msedge.exe'], ['Google Chrome', 'Google\\Chrome\\Application\\chrome.exe'], ['Brave', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'], ['Vivaldi', 'Vivaldi\\Application\\vivaldi.exe'], ['Chromium', 'Chromium\\Application\\chrome.exe']].flatMap(([n, rel]) => pf.map(b => [n, win32.join(b, rel)]))
    : platform === 'darwin'
      ? [['Microsoft Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'], ['Google Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], ['Brave', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'], ['Vivaldi', '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'], ['Chromium', '/Applications/Chromium.app/Contents/MacOS/Chromium']]
      : ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'vivaldi-stable'].map(n => {
        const r = (() => { try { return run('which', [n], { encoding: 'utf8' }); } catch { return {}; } })();
        return [n, r?.status === 0 ? String(r.stdout).trim() : `/usr/bin/${n}`];
      });
  const seen = new Set();
  return list.filter(([, p]) => p && exists(p) && !seen.has(p) && seen.add(p)).map(([name, path]) => ({ name, path }));
}

/**
 * The browser link mode drives: OPENFIG_MCP_BROWSER (a path), else the first installed Chromium-based
 * browser, else Google's Chrome for Testing, downloaded once (about 150 MB) into Playwright's cache.
 */
export async function resolveBrowser({ log = () => {} } = {}) {
  if (process.env.OPENFIG_MCP_BROWSER) return { name: basename(process.env.OPENFIG_MCP_BROWSER), path: process.env.OPENFIG_MCP_BROWSER };
  const found = installedBrowsers()[0];
  if (found) return found;
  const { chromium } = await import('playwright-core');
  if (!existsSync(chromium.executablePath())) {
    log('No Chromium-based browser installed: downloading Chrome for Testing once (about 150 MB)…');
    const cli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'install', 'chromium'], { encoding: 'utf8', timeout: 15 * 60 * 1000 });
    if (r.status !== 0 || !existsSync(chromium.executablePath())) throw new LinkError('no-browser', `Link mode needs a Chromium-based browser (Edge, Chrome, Brave…) and none is installed; downloading Chrome for Testing failed (${(r.stderr || r.error?.message || '').trim().split('\n').pop()}). Install Microsoft Edge or Google Chrome, or set OPENFIG_MCP_BROWSER to a browser's path.`);
  }
  return { name: 'Chrome for Testing', path: chromium.executablePath() };
}

/** The work email for single sign-on: OPENFIG_MCP_SSO_EMAIL, else the Windows work account (whoami /upn). */
export function workEmail({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  if (env.OPENFIG_MCP_SSO_EMAIL) return env.OPENFIG_MCP_SSO_EMAIL.trim();
  if (platform === 'win32') {
    try { const r = run('whoami', ['/upn'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }); const v = String(r.stdout || '').trim(); if (r.status === 0 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return v; } catch { /* not a work account */ }
  }
  return null;
}

// ---------------------------------------------------------------- the browser window

/** The link-mode profile for a browser (one per browser: profiles aren't portable between browsers). */
function profileFor(browser) {
  const p = join(profileRoot(), safeName(browser.name).toLowerCase().replace(/\s+/g, '-'));
  mkdirSync(p, { recursive: true });
  return p;
}

// Edge (and Chrome set to keep running in the background) keep processes alive after the window closes;
// the next launch on the same profile then collides with them. So: no background mode or startup boost,
// and after closing, wait until the browser has let go of the profile.
const LAUNCH_ARGS = ['--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--disable-features=msEdgeStartupBoost,msStartupBoost', '--hide-crash-restore-bubble', '--window-size=1280,860'];

async function launch(profile, browser, headless) {
  const { chromium } = await import('playwright-core');
  await released(profile);
  // Edge crashes on a download when its download history points at files that were moved away (every
  // fetch moves the .fig out): start each run without the profile's history. Cookies (the sign-in) are
  // stored separately and kept.
  for (const f of ['History', 'History-journal']) rmSync(join(profile, 'Default', f), { force: true });
  try {
    return await chromium.launchPersistentContext(profile, { executablePath: browser.path, headless, acceptDownloads: false, viewport: null, args: LAUNCH_ARGS });
  } catch (e) {
    if (/user data directory is already in use|ProcessSingleton|lock/i.test(e.message)) throw new LinkError('busy', 'Another openfig-mcp link-mode download is using the browser profile right now. Wait for it to finish and try again.');
    throw new LinkError('browser-failed', `${browser.name} could not be started (${e.message.split('\n')[0]}).`);
  }
}

async function shutdown(ctx, profile) {
  await ctx.close().catch(() => {});
  await released(profile);
}

/** Wait (up to `ms`) until no browser holds the profile: its lock file is gone (on Windows: deletable). */
async function released(profile, ms = 10000) {
  const locks = ['lockfile', 'SingletonLock'].map(f => join(profile, f));
  const held = f => { if (!existsSync(f)) return false; if (process.platform !== 'win32') return true; try { unlinkSync(f); return false; } catch { return true; } };
  const end = Date.now() + ms;
  while (Date.now() < end && locks.some(held)) await new Promise(r => setTimeout(r, 250));
}

/** Whether a running browser holds the profile (a lock left behind by a crash doesn't count). */
function inUse(profile) {
  if (process.platform === 'win32') {
    const f = join(profile, 'lockfile');
    if (!existsSync(f)) return false;
    try { unlinkSync(f); return false; } catch { return true; } // held open by the browser
  }
  // SingletonLock is a symlink to "<host>-<pid>"
  try {
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).split('-').pop());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) { return e.code === 'EPERM'; } // no lock, or the process is gone; EPERM: alive (another user's)
}

/**
 * Forget the Figma sign-in: delete the link-mode browser profiles (all, or the ones whose folder name
 * contains `browser`, e.g. "edge"). Refuses while a link-mode browser is using one. Returns the removed folders.
 */
export function signOut({ browser } = {}) {
  const root = profileRoot();
  if (!existsSync(root)) return [];
  const dirs = readdirSync(root).map(d => join(root, d)).filter(d => statSync(d).isDirectory() && (!browser || basename(d).includes(String(browser).toLowerCase())));
  const busy = dirs.filter(inUse);
  if (busy.length) throw new LinkError('busy', `A link-mode browser is using ${busy.map(d => basename(d)).join(', ')} right now (a server fetching the file, or a login window). Close it or wait for the fetch to finish, then try again.`);
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
    catch (e) { throw new LinkError('busy', `Could not delete ${d} (${e.code || e.message}): a browser may still be using it. Close it and try again.`); }
  }
  if (!browser && existsSync(root) && !readdirSync(root).length) rmSync(root, { recursive: true, force: true });
  return dirs;
}

// ---------------------------------------------------------------- the browser session

const AUTH_PATH = /^\/(login|signup|email_only|sso|saml|auth|oauth|verify|two_factor|2fa|reset_password|checkpoint|logout)\b/i;

/** What a Figma page shows: 'editor' | 'not-found' | 'no-access' | 'signin' | 'loading'. */
async function classify(page, origin) {
  const s = await page.evaluate(() => ({ href: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 2000), canvas: document.querySelectorAll('canvas').length })).catch(() => null);
  if (!s) return 'loading';
  const u = new URL(s.href);
  if (u.origin !== origin || AUTH_PATH.test(u.pathname)) return 'signin';
  if (/couldn.t find that one|deleted, moved, or made unavailable/i.test(s.text)) return 'not-found';
  if (/request access|ask for access|you need access|don.t have access/i.test(s.text)) return 'no-access';
  if (s.canvas) return 'editor';
  return 'loading';
}

/** Signed in when a page only signed-in users can open stays on figma (no redirect to sign-in). */
async function isSignedIn(page, origin) {
  await page.goto(`${origin}/files/recents-and-sharing`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1500);
  const u = new URL(page.url());
  return u.origin === origin && /^\/files\b/.test(u.pathname);
}

/**
 * Make sure the profile is signed in: reuse the session; else start Figma's sign-in and, with a work
 * email, choose single sign-on and enter it (the identity provider then signs in silently on managed
 * PCs); else wait for the person to sign in in the window (when allowed).
 */
async function ensureSignedIn(page, { origin, email, interactive, timeoutMs, ssoWaitMs = 30000, onStatus, onNeedsUser }) {
  if (await isSignedIn(page, origin)) return 'session';
  onStatus?.('signing-in');
  const start = Date.now(), end = start + timeoutMs;
  // with a work email: single sign-on first, given ssoWaitMs to finish silently; then (or without an
  // email) the person signs in in the window, if allowed
  if (email) await trySso(page, origin, email).catch(() => {});
  else await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  let needsUser = false;
  while (Date.now() < end) {
    if (page.isClosed()) throw new LinkError('window-closed', 'The Figma sign-in window was closed before signing in finished.');
    const u = new URL(page.url());
    if (u.origin === origin && !AUTH_PATH.test(u.pathname) && await isSignedIn(page, origin)) return needsUser ? 'signed-in' : (email ? 'sso' : 'signed-in');
    if (!needsUser && Date.now() - start > (email ? ssoWaitMs : 0)) {
      if (!interactive) throw new LinkError('signin', email
        ? `Silent single sign-on to Figma with ${email} did not complete. Run "npx openfig-mcp login" once to sign in in the link-mode window.`
        : 'The link-mode browser is not signed in to Figma. Run "npx openfig-mcp login" once to sign in.');
      needsUser = true;
      onStatus?.('needs-user');
      onNeedsUser?.(page); // tests: act as the person
    }
    await page.waitForTimeout(1500);
  }
  throw new LinkError('signin-timeout', `Signing in to Figma did not finish within ${Math.round(timeoutMs / 60000)} minutes.`);
}

/** Figma's sign-in page: choose single sign-on, enter the work email, continue. */
async function trySso(page, origin, email) {
  if (!AUTH_PATH.test(new URL(page.url()).pathname)) await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const sso = page.getByRole('button', { name: /single sign-on|log in with sso|use sso/i }).or(page.getByRole('link', { name: /single sign-on|log in with sso|use sso/i })).first();
  if (await sso.isVisible({ timeout: 4000 }).catch(() => false)) await sso.click();
  const field = page.locator('input[type=email], input[name=email], input[autocomplete=email]').first();
  if (!(await field.isVisible({ timeout: 4000 }).catch(() => false))) return;
  if (!(await field.inputValue())) await field.fill(email);
  const go = page.getByRole('button', { name: /^(continue|log in|sign in|next)\b/i }).first();
  if (await go.isVisible({ timeout: 2000 }).catch(() => false)) await go.click(); else await field.press('Enter');
}

// ---------------------------------------------------------------- the download

/**
 * Wait for the saved .fig in `dir` (the folder the browser downloads into). Done when the browser reports
 * the download complete, or when the file in the folder (even still named .crdownload: Edge can crash while
 * finishing a download it has fully written) is a complete .fig and its size has stopped changing.
 */
async function waitForFig(dir, { progress, timeoutMs, closed }) {
  const end = Date.now() + timeoutMs;
  let last = null;
  // the browser renames .crdownload to .fig at any moment: a file listed a moment ago may be gone
  const sizeOf = f => { try { return statSync(f).size; } catch { return -1; } };
  while (Date.now() < end) {
    if (progress.state === 'canceled') throw new LinkError('download-failed', 'The browser canceled the download.');
    const files = (() => { try { return readdirSync(dir).map(f => join(dir, f)).filter(f => { try { return statSync(f).isFile(); } catch { return false; } }); } catch { return []; } })();
    const done = files.find(f => /\.fig$/i.test(f));
    if (progress.state === 'completed' && done) return done;
    const candidate = done || files[0];
    if (candidate) {
      const size = sizeOf(candidate);
      if (size < 0) { last = null; await new Promise(r => setTimeout(r, 250)); continue; } // just renamed: list again
      if (last && last.file === candidate && last.size === size && size > 0) {
        try { readFigMeta(candidate); return candidate; } catch { /* not complete yet */ }
      }
      last = { file: candidate, size };
    }
    if (closed() && !candidate) throw new LinkError('download-failed', 'The browser closed (or crashed) before the download finished, and nothing usable was saved.');
    if (closed() && candidate && last?.file === candidate && last.size === sizeOf(candidate)) {
      try { readFigMeta(candidate); return candidate; } catch (e) { throw new LinkError('bad-download', `The downloaded file isn't a usable .fig (${e.message}).`); }
    }
    await new Promise(r => setTimeout(r, closed() ? 500 : 1000));
  }
  return null;
}

/** Open the file in the editor and run Main menu > File > Save local copy (the browser saves into the download folder). */
async function saveLocalCopy(page, { origin, link, loadTimeoutMs, onStatus }) {
  onStatus?.('opening');
  await page.goto(origin + link.path, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const end = Date.now() + loadTimeoutMs;
  let state = 'loading';
  while (Date.now() < end && (state = await classify(page, origin)) === 'loading') await page.waitForTimeout(1000);
  if (state === 'not-found') throw new LinkError('not-found', `Figma says it can't find ${link.url}: the file doesn't exist, was deleted or moved, or the signed-in account has no access to it.`);
  if (state === 'no-access') throw new LinkError('no-access', `The signed-in Figma account has no access to ${link.url}. Ask the file's owner for access.`);
  if (state === 'signin') throw new LinkError('signin', 'Figma asked to sign in again while opening the file.');
  if (state !== 'editor') throw new LinkError('load-timeout', `The Figma editor did not finish loading ${link.url} within ${Math.round(loadTimeoutMs / 1000)} s.`);
  await page.waitForTimeout(3000); // the document finishes loading after the canvas appears
  onStatus?.('downloading');
  const items = () => page.evaluate(() => [...document.querySelectorAll('[role=menuitem]')].map(e => (e.getAttribute('aria-label') || e.innerText || '').trim())).catch(() => []);
  let via = 'menu';
  try {
    await page.getByRole('button', { name: 'Main menu' }).first().click({ timeout: 10000 });
    await page.getByRole('menuitem', { name: /^File\b/ }).first().hover({ timeout: 5000 });
    const save = page.getByRole('menuitem', { name: /^Save local copy/i }).first();
    if (!(await save.isVisible({ timeout: 3000 }).catch(() => false))) {
      const list = await items();
      if (list.some(t => /^(Duplicate|Export|New)\b/i.test(t))) throw new LinkError('no-copy', `"Save local copy" isn't in the File menu for ${link.url}: the owner has disabled copying for viewers, so the file can't be downloaded. Ask for edit access or a copy.`);
      throw new Error('menu not found');
    }
    await save.click();
  } catch (e) {
    if (e instanceof LinkError) throw e;
    // fallback: Figma's Actions search (Ctrl+K / Cmd+K)
    via = 'actions';
    await page.keyboard.press('Escape').catch(() => {});
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
    await page.waitForTimeout(600);
    await page.keyboard.type('Save local copy', { delay: 20 });
    await page.waitForTimeout(800);
    await page.keyboard.press('Enter');
  }
  return via;
}

/**
 * Get a fresh .fig for a Figma link. Returns { path, name, browser, signin }; throws a LinkError.
 * opts: origin (tests), headless (tests only: real Figma blocks headless browsers), interactive (allow a
 * visible sign-in), onStatus(status), timeouts.
 */
export async function fetchFigmaFile(linkOrUrl, opts = {}) {
  const link = typeof linkOrUrl === 'string' ? parseFigmaLink(linkOrUrl) : linkOrUrl;
  const { origin = 'https://www.figma.com', headless = false, interactive = true, onStatus, onNeedsUser, log = () => {},
    signinTimeoutMs = 5 * 60 * 1000, ssoWaitMs = 30000, loadTimeoutMs = 3 * 60 * 1000, downloadTimeoutMs = 5 * 60 * 1000, outRoot = linksRoot() } = opts;
  const browser = opts.browser || await resolveBrowser({ log });
  const email = opts.email === undefined ? workEmail() : opts.email;
  const profile = profileFor(browser);
  onStatus?.('starting');
  const ctx = await launch(profile, browser, headless);
  let closed = false;
  ctx.on('close', () => { closed = true; });
  // the browser saves downloads straight into a folder of ours (not through Playwright's download
  // handling, which crashes Edge on a reused profile)
  const incoming = join(outRoot, link.key, `.incoming-${process.pid}-${Date.now()}`);
  mkdirSync(incoming, { recursive: true });
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    const progress = { state: null };
    cdp.on('Browser.downloadProgress', e => { progress.state = e.state; });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: incoming, eventsEnabled: true });
    const signin = await ensureSignedIn(page, { origin, email, interactive, timeoutMs: signinTimeoutMs, ssoWaitMs, onStatus, onNeedsUser });
    const via = await saveLocalCopy(page, { origin, link, loadTimeoutMs, onStatus });
    const file = await waitForFig(incoming, { progress, timeoutMs: downloadTimeoutMs, closed: () => closed });
    if (!file) throw new LinkError('no-download', `Save local copy (via the ${via === 'menu' ? 'File menu' : 'Actions search'}) didn't produce a download within ${Math.round(downloadTimeoutMs / 1000)} s. Figma's menus may have changed.`);
    let meta;
    try { meta = readFigMeta(file); } catch (e) { throw new LinkError('bad-download', `The downloaded file isn't a usable .fig (${e.message}).`); }
    const dest = join(outRoot, link.key, `${safeName(meta.file_name || basename(file).replace(/\.fig(\.crdownload)?$/i, ''))}.fig`);
    try { if (existsSync(dest)) unlinkSync(dest); renameSync(file, dest); } catch { copyFileSync(file, dest); }
    onStatus?.('ready');
    return { path: dest, name: meta.file_name, browser: browser.name, signin, size: statSync(dest).size };
  } finally {
    await shutdown(ctx, profile);
    rmSync(incoming, { recursive: true, force: true });
  }
}

/** Sign the link-mode profile in (visible window), for "openfig-mcp login". */
export async function signIn(opts = {}) {
  const { origin = 'https://www.figma.com', headless = false, timeoutMs = 10 * 60 * 1000, onStatus, log = () => {} } = opts;
  const browser = opts.browser || await resolveBrowser({ log });
  const profile = profileFor(browser);
  const ctx = await launch(profile, browser, headless);
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    return await ensureSignedIn(page, { origin, email: opts.email === undefined ? workEmail() : opts.email, interactive: true, timeoutMs, onStatus });
  } finally { await shutdown(ctx, profile); }
}

// ---------------------------------------------------------------- the server's background fetch

const STATUS_TEXT = {
  starting: 'starting the link-mode browser',
  'signing-in': 'signing in to Figma (single sign-on)',
  'needs-user': 'waiting for the user to sign in to Figma in the window that opened (first time only)',
  opening: 'opening the file in Figma',
  downloading: 'downloading the file (Save local copy)',
};

/** One fetch per server start, in the background; tools wait on it. */
export class FigmaLink {
  constructor(link, opts = {}) {
    this.link = typeof link === 'string' ? parseFigmaLink(link) : link;
    this.opts = opts;
    this.status = 'idle';
  }
  start() {
    if (this.status === 'running') return this;
    this.status = 'running'; this.step = 'starting'; this.error = null; this.result = null;
    this.promise = fetchFigmaFile(this.link, { ...this.opts, onStatus: s => { this.step = s; } })
      .then(r => { this.result = r; this.status = 'ready'; }, e => { this.error = e; this.status = 'failed'; });
    return this;
  }
  /** Resolve with the status once ready/failed, or after `ms` while still running. */
  async wait(ms) {
    if (this.status !== 'running') return this.status;
    await Promise.race([this.promise, new Promise(r => setTimeout(r, ms).unref?.())]);
    return this.status;
  }
  get path() { return this.result?.path || null; }
  runningMessage() {
    return [
      `The design is being fetched from ${this.link.url}: ${STATUS_TEXT[this.step] || this.step}.`,
      this.step === 'needs-user'
        ? 'Tell the user: a browser window opened for signing in to Figma (first time, or the session expired); they should sign in there, and the download then continues by itself. Stop until they confirm.'
        : 'This takes about a minute. Wait a moment and call the tool again; don\'t continue the work without the file.',
    ].join('\n');
  }
  failureMessage() {
    const e = this.error;
    return [`The design could not be fetched from ${this.link.url}: ${e?.message || e}`,
      'Tell the user exactly this and stop. When they have fixed it, call reload_figma_link (or restart the MCP server).'].join('\n');
  }
}
