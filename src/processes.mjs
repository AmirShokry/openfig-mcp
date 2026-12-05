// Processes the server starts for the agent (the dev server verify_implementation checks), so the
// agent doesn't have to start them in background terminals that pile up. Each is started once per
// command + folder, reused by every later verification for the rest of the session, and stopped (with
// its whole process tree) when the MCP server exits.
import { spawn, spawnSync } from 'child_process';
import { resolve } from 'path';

const running = new Map(); // key -> { child, log, command, cwd }

/** Kill a process and everything it started (npm -> node -> vite …). */
export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, 'SIGTERM'); // the child leads its own process group
  } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

async function reachable(url) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    const r = await fetch(url, { signal: ctl.signal, redirect: 'manual' }).finally(() => clearTimeout(t));
    await r.body?.cancel?.();
    return true; // any HTTP answer means the server is up
  } catch { return false; }
}

/**
 * Make sure `url` is served: reuse the server started earlier for this command, or start `command`
 * in `cwd` and wait until `url` answers. Returns { started, reused, pid }.
 */
export async function ensureServer(url, command, cwd, { timeoutMs = 120000 } = {}) {
  const dir = resolve(cwd || process.cwd());
  const key = `${dir}\n${command}`;
  const have = running.get(key);
  if (have && have.child.exitCode === null && await reachable(url)) return { reused: true, pid: have.child.pid };
  if (have) stopServer(key);
  if (await reachable(url)) return { alreadyRunning: true }; // started by someone else: leave it alone
  const child = spawn(command, { cwd: dir, shell: true, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, BROWSER: 'none', CI: process.env.CI || '' } });
  // stdin stays open: servers like esbuild --serve stop when it closes (and so they also stop if this process dies)
  const entry = { child, log: '', command, cwd: dir };
  const keep = d => { entry.log = (entry.log + d).slice(-4000); };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  child.on('exit', () => { if (running.get(key) === entry) running.delete(key); });
  running.set(key, entry);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child.exitCode !== null) { running.delete(key); throw new Error(`"${command}" exited (code ${child.exitCode}) before ${url} answered. Output:\n${entry.log.slice(-1500)}`); }
    if (await reachable(url)) return { started: true, pid: child.pid };
    await new Promise(r => setTimeout(r, 500));
  }
  stopServer(key);
  throw new Error(`${url} did not answer within ${Math.round(timeoutMs / 1000)}s after starting "${command}". Output:\n${entry.log.slice(-1500)}`);
}

export function stopServer(key) {
  const e = running.get(key);
  if (!e) return;
  running.delete(key);
  killTree(e.child);
}

export function stopAll() { for (const k of [...running.keys()]) stopServer(k); }
export const runningServers = () => [...running.values()].map(e => ({ command: e.command, cwd: e.cwd, pid: e.child.pid }));

let guarded = false;
/**
 * Exit (stopping everything started) when the client goes away: stdin closes, a signal arrives, or the
 * parent process dies. On Windows `npx` wraps the server in cmd/npm processes, and when only the
 * wrapper is killed stdin can stay open, which would otherwise leave this process running forever.
 */
export function guardLifetime({ onExit } = {}) {
  if (guarded) return;
  guarded = true;
  let done = false;
  const exit = code => {
    if (done) return;
    done = true;
    try { stopAll(); onExit?.(); } finally { process.exit(code); }
  };
  process.stdin.on('end', () => exit(0));
  process.stdin.on('close', () => exit(0));
  process.stdout.on('error', () => exit(0)); // EPIPE: nobody is reading any more
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => exit(0)); } catch { /* not on this platform */ } }
  process.on('exit', () => stopAll());
  const ppid = process.ppid;
  const timer = setInterval(() => {
    let alive = true;
    try { process.kill(ppid, 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (!alive || (process.platform !== 'win32' && process.ppid !== ppid)) exit(0);
  }, 5000);
  timer.unref();
}
