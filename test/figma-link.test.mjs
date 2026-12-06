// Link mode (beta), without touching Figma: a local fake figma.com + identity provider (test/fake-figma.mjs)
// and an installed Chromium-based browser in headless mode (allowed for the local fake only; real Figma is
// opened in a visible window). Skipped when no such browser is installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync, writeFileSync as require_write } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { inflateRawSync } from 'zlib';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseFigmaLink, readFigMeta, fetchFigmaFile, installedBrowsers, workEmail, isLink, LinkError, signOut } from '../src/figma-link.mjs';
import { findBrowser } from '../src/verify.mjs';
import { startFakeFigma } from './fake-figma.mjs';
import { FigFile } from '../src/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NAME = 'Food Delivery Kit (Community)';
const KEY = 'AbCdEf1234567890XyZ';
const exe = findBrowser();
const skip = exe ? false : 'no Chromium-based browser installed';

// ---------------------------------------------------------------- a .fig with a chosen name
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(entries) {
  const loc = [], cen = []; let off = 0;
  for (const [name, data] of Object.entries(entries)) {
    const n = Buffer.from(name), d = Buffer.from(data), crc = crc32(d);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt32LE(crc, 14); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    loc.push(l, n, d); cen.push(c, n); off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(cen.length / 2, 8); e.writeUInt16LE(cen.length / 2, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...loc, cd, e]);
}
function unzip(buf) {
  const out = {}; let e = buf.length - 22; while (buf.readUInt32LE(e) !== 0x06054b50) e--;
  let p = buf.readUInt32LE(e + 16);
  for (let i = buf.readUInt16LE(e + 10); i > 0; i--) {
    const method = buf.readUInt16LE(p + 10), cs = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), lo = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString(); p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const s = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), d = buf.subarray(s, s + cs);
    out[name] = method === 8 ? inflateRawSync(d) : Buffer.from(d);
  }
  return out;
}
const FIG = zip({ ...unzip(readFileSync(join(here, 'fixtures', 'basic-shapes.fig'))), 'meta.json': JSON.stringify({ file_name: NAME, exported_at: new Date().toISOString() }) });

// ---------------------------------------------------------------- pure parts
test('parseFigmaLink: design, file, prototype and branch links; clear errors for the rest', () => {
  const d = parseFigmaLink(`https://www.figma.com/design/${KEY}/Food-Delivery?node-id=1-2&t=x`);
  assert.equal(d.key, KEY); assert.equal(d.url, `https://www.figma.com/design/${KEY}/Food-Delivery`); assert.equal(d.path, `/design/${KEY}/Food-Delivery`);
  assert.equal(parseFigmaLink(`https://figma.com/file/${KEY}/Old`).url, `https://www.figma.com/design/${KEY}/Old`);
  assert.equal(parseFigmaLink(`https://www.figma.com/proto/${KEY}/P?node-id=1-2`).url, `https://www.figma.com/design/${KEY}/P`);
  const b = parseFigmaLink(`https://www.figma.com/design/${KEY}/branch/BrAnCh1234567890/X`);
  assert.equal(b.key, 'BrAnCh1234567890'); assert.equal(b.fileKey, KEY);
  for (const [input, re] of [
    ['nope', /not a valid link/], ['https://example.com/design/AbCdEf1234567890/x', /not a Figma link/],
    [`https://www.figma.com/board/${KEY}/B`, /FigJam board/], [`https://www.figma.com/slides/${KEY}/S`, /Slides deck/],
    [`https://www.figma.com/make/${KEY}/M`, /Figma Make/], ['https://www.figma.com/community/file/123/kit', /Community page/],
    ['https://www.figma.com/design/short/x', /no valid file key/], ['https://www.figma.com/files/recents', /not a link to a Figma file/],
  ]) assert.throws(() => parseFigmaLink(input), re, input);
  assert.ok(isLink('https://x') && !isLink('a.fig'));
});

test('readFigMeta and the browser/email discovery helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oflm-'));
  try {
    const f = join(dir, 'a.fig'); require_write(f, FIG);
    assert.equal(readFigMeta(f).file_name, NAME);
    require_write(f, Buffer.from('<html>'));
    assert.throws(() => readFigMeta(f), /not a \.fig/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const ex = p => p.includes('Edge') || p.includes('Google\\Chrome');
  assert.deepEqual(installedBrowsers({ platform: 'win32', env: { ProgramFiles: 'P', 'ProgramFiles(x86)': 'X' }, exists: p => ex(p) && p.startsWith('X') }).map(b => b.name), ['Microsoft Edge', 'Google Chrome']);
  assert.equal(installedBrowsers({ platform: 'darwin', exists: p => p.includes('Google Chrome.app') })[0].name, 'Google Chrome');
  assert.equal(workEmail({ platform: 'win32', env: {}, run: () => ({ status: 0, stdout: 'jane.doe@corp.com\r\n' }) }), 'jane.doe@corp.com');
  assert.equal(workEmail({ platform: 'win32', env: {}, run: () => ({ status: 1, stdout: 'ERROR: Unable to get UPN' }) }), null);
  assert.equal(workEmail({ platform: 'linux', env: { OPENFIG_MCP_SSO_EMAIL: 'a@b.co' } }), 'a@b.co');
});

// ---------------------------------------------------------------- against the fake Figma
let fake, root;
const browser = exe ? { name: 'Test Browser', path: exe } : null;
const run = (key, opts = {}) => fetchFigmaFile(`https://www.figma.com/design/${key}/Food-Delivery`, { origin: fake.origin, headless: true, browser, email: 'jane.doe@corp.com', outRoot: join(root, 'out'), loadTimeoutMs: 15000, downloadTimeoutMs: 15000, signinTimeoutMs: 20000, ssoWaitMs: 8000, ...opts });
before(async () => {
  if (skip) return;
  root = mkdtempSync(join(tmpdir(), 'oflink-'));
  process.env.OPENFIG_MCP_PROFILE_DIR = join(root, 'profile');
  fake = await startFakeFigma({ fig: FIG, name: NAME, sso: 'silent' });
});
after(async () => { await fake?.close(); if (root) rmSync(root, { recursive: true, force: true }); delete process.env.OPENFIG_MCP_PROFILE_DIR; });

test('first run: silent single sign-on with the work email, then Save local copy; the .fig is checked and cached', { skip, timeout: 90000 }, async () => {
  const steps = [];
  const r = await run(KEY, { onStatus: s => steps.push(s) });
  assert.equal(r.signin, 'sso');
  assert.deepEqual(fake.stats.ssoEmails, ['jane.doe@corp.com']);
  assert.equal(fake.stats.downloads, 1);
  assert.equal(r.path, join(root, 'out', KEY, `${NAME}.fig`));
  assert.deepEqual(steps.filter((s, i) => s !== steps[i - 1]), ['starting', 'signing-in', 'opening', 'downloading', 'ready']);
  const f = await FigFile.open(r.path);
  assert.ok(f.listFrames().length > 0);
  assert.deepEqual(readdirSync(join(root, 'out', KEY)), [`${NAME}.fig`]); // no temporary files left
});

test('next runs reuse the session: no sign-in at all', { skip, timeout: 60000 }, async () => {
  const before = fake.stats.ssoEmails.length;
  const r = await run(KEY);
  assert.equal(r.signin, 'session');
  assert.equal(fake.stats.ssoEmails.length, before);
});

test('failures stop with a clear reason: not found, no access, copying disabled, broken download, never loads', { skip, timeout: 120000 }, async () => {
  const fails = async (key, code, re, opts) => { await assert.rejects(run(key, opts), e => e instanceof LinkError && e.code === code && re.test(e.message), `${key} -> ${code}`); };
  await fails('NotFoundKey00', 'not-found', /can't find .*doesn't exist, was deleted or moved, or the signed-in account has no access/);
  await fails('NoAccessKey00', 'no-access', /no access .*Ask the file's owner/);
  await fails('NoCopyKey0000', 'no-copy', /owner has disabled copying/);
  // a broken file: refused as not a .fig (Edge may crash before keeping it: then 'download-failed')
  await assert.rejects(run('BrokenKey0000'), e => (e.code === 'bad-download' && /isn't a usable \.fig/.test(e.message)) || (e.code === 'download-failed' && /closed \(or crashed\)/.test(e.message)));
  await fails('NeverLoads000', 'load-timeout', /did not finish loading/, { loadTimeoutMs: 3000 });
});

test('when the Main menu changes, Save local copy runs through Figma\'s Actions search (Ctrl+K)', { skip, timeout: 90000 }, async () => {
  const other = await startFakeFigma({ fig: FIG, name: NAME, sso: 'silent', hideMainMenu: true });
  try {
    const r = await run(KEY, { origin: other.origin, outRoot: join(root, 'out2') });
    assert.equal(other.stats.downloads, 1);
    assert.ok(existsSync(r.path));
  } finally { await other.close(); }
});

test('sign-in that needs the person: stops clearly when not allowed, waits for them when allowed', { skip, timeout: 120000 }, async () => {
  const clicky = await startFakeFigma({ fig: FIG, name: NAME, sso: 'click' });
  const prev = process.env.OPENFIG_MCP_PROFILE_DIR;
  try {
    process.env.OPENFIG_MCP_PROFILE_DIR = join(root, 'profile-click'); // a fresh, signed-out profile
    await assert.rejects(run(KEY, { origin: clicky.origin, interactive: false, ssoWaitMs: 3000 }), e => e.code === 'signin' && /Silent single sign-on .*jane\.doe@corp\.com.*npx openfig-mcp login/.test(e.message));
    await assert.rejects(run(KEY, { origin: clicky.origin, interactive: false, email: null }), e => e.code === 'signin' && /not signed in .*npx openfig-mcp login/.test(e.message));
    // allowed: the person clicks "Sign in" at the identity provider (here: the test does)
    const steps = [];
    const r = await run(KEY, { origin: clicky.origin, ssoWaitMs: 2000, onStatus: s => steps.push(s), onNeedsUser: page => page.getByRole('button', { name: 'Sign in' }).click({ timeout: 10000 }).catch(() => {}) });
    assert.ok(steps.includes('needs-user'));
    assert.equal(r.signin, 'signed-in');
    assert.ok(existsSync(r.path));
  } finally { process.env.OPENFIG_MCP_PROFILE_DIR = prev; await clicky.close(); }
});

test('logout deletes the saved sign-in (refused while a browser uses it); the next run signs in again', { skip, timeout: 90000 }, async () => {
  const profile = join(process.env.OPENFIG_MCP_PROFILE_DIR, readdirSync(process.env.OPENFIG_MCP_PROFILE_DIR)[0]);
  // a browser holding the profile: refused, nothing deleted
  const { chromium } = await import('playwright-core');
  const holder = await chromium.launchPersistentContext(profile, { executablePath: exe, headless: true });
  try {
    assert.throws(() => signOut(), e => e instanceof LinkError && e.code === 'busy' && /using .* right now/.test(e.message));
    assert.ok(existsSync(profile));
  } finally { await holder.close(); }
  // only another browser's profiles: nothing matches, nothing deleted
  assert.deepEqual(signOut({ browser: 'no-such-browser' }), []);
  assert.ok(existsSync(profile));
  // signed out: the profile is gone, and the next fetch signs in again
  assert.deepEqual(signOut(), [profile]);
  assert.ok(!existsSync(process.env.OPENFIG_MCP_PROFILE_DIR));
  assert.deepEqual(signOut(), []);
  const before = fake.stats.ssoEmails.length;
  const r = await run(KEY);
  assert.equal(r.signin, 'sso');
  assert.equal(fake.stats.ssoEmails.length, before + 1);
});

// ---------------------------------------------------------------- the MCP server in link mode
const bin =join(here, '..', 'bin', 'openfig-mcp.mjs');
async function serve(args, env) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, ...args], env: { ...process.env, ...env }, stderr: 'ignore' }));
  const call = async (name, a = {}) => { const r = await client.callTool({ name, arguments: a }); return { ...r, text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n') }; };
  return { client, call };
}

test('MCP server in link mode: fetches at start; mixing with .fig files and bad links are refused with an explanation', { skip, timeout: 120000 }, async () => {
  const env = { OPENFIG_MCP_TEST_ORIGIN: fake.origin, OPENFIG_MCP_TEST_HEADLESS: '1', OPENFIG_MCP_BROWSER: exe, OPENFIG_MCP_PROFILE_DIR: join(root, 'profile-srv'), OPENFIG_MCP_EXPORT_DIR: join(root, 'export'), OPENFIG_MCP_SSO_EMAIL: 'jane.doe@corp.com', OPENFIG_MCP_LINK_WAIT_MS: '60000' };
  const link = `https://www.figma.com/design/${KEY}/Food-Delivery`;
  const s = await serve([link], env);
  try {
    const frames = await s.call('list_frames');
    assert.ok(!frames.isError, frames.text);
    assert.match(frames.text, /frames:/);
    assert.match((await s.call('list_fig_files')).text, new RegExp(`Link mode .*\\n.*figma-links.*${NAME.replace(/[()]/g, '\\$&')}\\.fig`));
    const mixed = await s.call('list_frames', { file: 'other.fig' });
    assert.ok(mixed.isError); assert.match(mixed.text, /works from the Figma link .*can't also open \.fig files/);
  } finally { await s.client.close(); }
  const both = await serve([link, join(here, 'fixtures', 'basic-shapes.fig')], env);
  try { const r = await both.call('list_frames'); assert.ok(r.isError); assert.match(r.text, /both a Figma link .* and \.fig files.*Use one or the other/s); } finally { await both.client.close(); }
  const board = await serve([`https://www.figma.com/board/${KEY}/B`], env);
  try { const r = await board.call('list_frames'); assert.ok(r.isError); assert.match(r.text, /FigJam board/); } finally { await board.client.close(); }
  const missing = await serve(['https://www.figma.com/design/NotFoundKey00/X'], env);
  try { const r = await missing.call('list_frames'); assert.ok(r.isError); assert.match(r.text, /can't find[\s\S]*Tell the user exactly this and stop/); } finally { await missing.client.close(); }
});
