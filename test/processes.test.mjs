// Verification attributes cleanup, the dev server verify_implementation starts, and the server's lifetime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'fs';
import { join, dirname, resolve, basename } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as cleanup from '../src/cleanup.mjs';
import { ensureServer, stopAll, runningServers } from '../src/processes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitFor = async (fn, ms = 15000) => { const until = Date.now() + ms; while (Date.now() < until) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

test('finish_verification reports leftover verification attributes and Figma comments in the given files, changes nothing', () => {
  const { findVerificationLeftovers, leftoversReport } = cleanup;
  const dir = mkdtempSync(join(tmpdir(), 'ofleft-'));
  try {
    const tsx = 'export const Card = () => (\n  <div data-figma-id="1:2" className="card">{/* Figma: header */}\n    <h2 style={{ borderRadius: 8 }}>Title</h2> // figma radius\n    {/* real explanation */}\n  </div>);\nconst url = "https://www.figma.com/file/abc";\n';
    const html = '<!-- Figma frame: Login -->\n<main data-id="12:34" data-testid="x"><p>Hi</p></main>\n';
    const clean = 'export const ok = 1; // matches the grid\n';
    writeFileSync(join(dir, 'Card.tsx'), tsx);
    writeFileSync(join(dir, 'page.html'), html);
    writeFileSync(join(dir, 'clean.ts'), clean);
    const r = findVerificationLeftovers(['Card.tsx', 'page.html', 'clean.ts', 'gone.ts'], { base: dir });
    assert.equal(r.checked, 3);
    assert.deepEqual(r.missing, ['gone.ts']);
    assert.deepEqual(r.found.map(f => `${f.file}:${f.line}:${f.kind}`), ['Card.tsx:2:attribute', 'Card.tsx:3:comment', 'page.html:1:comment', 'page.html:2:attribute']);
    const report = leftoversReport(r);
    assert.match(report, /Nothing was changed/);
    assert.match(report, /Card\.tsx:2  \[attribute\]/);
    // report only: the files are untouched
    assert.equal(readFileSync(join(dir, 'Card.tsx'), 'utf8'), tsx);
    assert.equal(readFileSync(join(dir, 'page.html'), 'utf8'), html);
    assert.match(leftoversReport(findVerificationLeftovers(['clean.ts'], { base: dir })), /No verification attributes .* in the 1 file you changed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verify dev server: started once, reused, and stopped with its whole process tree', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofsrv-'));
  try {
    // a "dev server" that runs as a grandchild (like npm run dev -> vite)
    writeFileSync(join(dir, 'server.cjs'), "require('http').createServer((q, s) => s.end('<div>ok</div>')).listen(+process.argv[2]);");
    writeFileSync(join(dir, 'launch.cjs'), "require('child_process').spawn(process.execPath, [__dirname + '/server.cjs', process.argv[2]], { stdio: 'inherit' }); setInterval(() => {}, 1000);");
    const port = 40000 + Math.floor(Math.random() * 20000);
    const url = `http://127.0.0.1:${port}/`;
    const cmd = `"${process.execPath}" launch.cjs ${port}`;
    const a = await ensureServer(url, cmd, dir, { timeoutMs: 20000 });
    assert.ok(a.started);
    const b = await ensureServer(url, cmd, dir);
    assert.ok(b.reused);
    assert.equal(runningServers().length, 1);
    stopAll();
    assert.ok(await waitFor(async () => { try { await fetch(url); return false; } catch { return true; } }), 'the grandchild server is stopped too');
    assert.equal(runningServers().length, 0);
  } finally { stopAll(); rmSync(dir, { recursive: true, force: true }); }
});

test('the MCP server exits when its parent dies even if stdin stays open (npx wrapper killed)', { timeout: 60000 }, async () => {
  const bin = resolve(here, '..', 'bin', 'openfig-mcp.mjs');
  // wrapper -> server, with the server's stdin inherited from the wrapper (this test keeps that pipe open)
  const wrapper = spawn(process.execPath, ['-e', `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(bin)}], { stdio: 'inherit' }); console.error('PID ' + c.pid); setInterval(() => {}, 1000);`], { stdio: ['pipe', 'pipe', 'pipe'] });
  let pid;
  wrapper.stderr.on('data', d => { const m = String(d).match(/PID (\d+)/); if (m) pid = +m[1]; });
  assert.ok(await waitFor(() => pid && alive(pid)), 'server started');
  wrapper.kill('SIGKILL'); // only the wrapper: stdin of the server is still held open by this process
  assert.ok(await waitFor(() => !alive(pid), 20000), 'server exited after its parent died');
  wrapper.stdin.destroy();
});

test('preview harness: general instructions to render the whole page the screen is on, for any stack', async () => {
  const { harnessGuide, freePort, HARNESS_DIR } = await import('../src/harness.mjs');
  const port = await freePort();
  const g = harnessGuide({ root: '/work/app', frameId: '12:34', name: 'Dashboard', width: 1440.4, height: 900, port, route: 'dashboard' });
  assert.match(g, /global styles[\s\S]*layout[\s\S]*providers/);
  assert.match(g, /First choice: the app itself/);
  assert.match(g, new RegExp(`It lives in [^\\n]*${HARNESS_DIR.replace('.', '\\.')}`));
  assert.match(g, /renders the whole page the screen is on/);
  assert.match(g, /data-figma-id="12:34"/);
  assert.match(g, /sized 1440×900px/);
  // a call to make, with the route
  const call = JSON.parse(g.match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.deepEqual([call.frame, call.target], ['12:34', `http://127.0.0.1:${port}/dashboard`]);
  // no framework's code: the agent builds it the project's way
  assert.doesNotMatch(g, /import |createRoot|vite\.config|esbuild/);
});
