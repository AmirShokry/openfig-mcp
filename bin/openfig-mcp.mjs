#!/usr/bin/env node
// openfig-mcp — MCP server (default) + a small CLI for humans/CI.
import { resolve } from 'path';
import { writeFileSync } from 'fs';

const HELP = `openfig-mcp — Figma .fig files as LLM-ready design data (MCP server + CLI)

MCP server (stdio):
  openfig-mcp [file.fig | folder ...]     Serve the given .fig files / folders (default: workspace roots, then cwd)
  openfig-mcp <figma link>                Link mode (beta): fetch a fresh copy of the file at every start

CLI:
  openfig-mcp frames  <file.fig> [query]           List pages / frames
  openfig-mcp export  <file.fig> <frame> [-o dir] [--fluid-text]  Export frame → index.html, styles.css, tokens.css, assets/, spec.json, preview.png
  openfig-mcp render  <file.fig> <frame> [-o out.png] [--max 1600]
  openfig-mcp tokens  <file.fig> [--json]          Design tokens as CSS variables (or JSON)
  openfig-mcp components <file.fig> [query]
  openfig-mcp search  <file.fig> <query>
  openfig-mcp flows   <file.fig>
  openfig-mcp fetch   <figma link>                 Link mode (beta): download a fresh .fig, print its path.
                                                   Every command also accepts a link for <file.fig>.
  openfig-mcp login                                Link mode: sign in to Figma once in the link-mode browser
  openfig-mcp logout  [browser]                    Link mode: forget the Figma sign-in (deletes the link-mode
                                                   browser profiles, or only one browser's, e.g. "edge")

<frame> = node id ("1:234"), Figma URL with node-id, or frame name.
Options:
  --max-chars <n>   Character budget for one MCP tool response (default 100000; e.g. 200000 or 200k
                    for large-context models). Tools also accept a per-call maxChars.

Env: OPENFIG_MCP_MAX_CHARS=<n>       same as --max-chars
     OPENFIG_MCP_FONT_DIRS=dir1;dir2  extra local font folders used for preview renders
     OPENFIG_MCP_FIGMA_URL=<link>     link mode (same as passing the link)
     OPENFIG_MCP_SSO_EMAIL=<email>    work email for single sign-on (default on Windows: the work account)
     OPENFIG_MCP_BROWSER=<path>       browser for link mode (default: Edge, Chrome… or Chrome for Testing)`;

const argv = process.argv.slice(2);
const CMDS = new Set(['frames', 'export', 'render', 'tokens', 'components', 'search', 'flows', 'fetch', 'login', 'logout']);
const flag = (name, def) => { const i = argv.indexOf(name); if (i < 0) return def; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const bool = name => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };

if (argv[0] === '-h' || argv[0] === '--help') { console.log(HELP); process.exit(0); }
if (argv[0] === '-v' || argv[0] === '--version') { const { createRequire } = await import('module'); console.log(createRequire(import.meta.url)('../package.json').version); process.exit(0); }

if (!CMDS.has(argv[0])) {
  // ---------------- MCP server
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { createServer } = await import('../src/server.mjs');
  const eq = argv.find(a => a.startsWith('--max-chars='));
  if (eq) argv.splice(argv.indexOf(eq), 1);
  const maxChars = eq ? eq.slice('--max-chars='.length) : flag('--max-chars');
  let server;
  try { server = createServer({ paths: argv.filter(a => !a.startsWith('-')), maxChars }); }
  catch (e) { process.stderr.write(`[openfig-mcp] ${e.message}\n`); process.exit(1); }
  await server.connect(new StdioServerTransport());
  // exit with the client (stdin closed, signal, parent gone) and stop any dev server started for verification
  const { guardLifetime } = await import('../src/processes.mjs');
  guardLifetime();
  process.stderr.write(`[openfig-mcp] ready (${argv.length ? argv.join(', ') : 'workspace roots / cwd'})\n`);
} else {
  // ---------------- CLI
  const { FigFile } = await import('../src/api.mjs');
  const cmd = argv.shift();
  const out = flag('-o') ?? flag('--out');
  const max = +flag('--max', 1600);
  const asJson = bool('--json');
  const fluid = bool('--fluid-text');
  let [file, arg] = argv;
  const say = m => console.error(m);
  const status = { 'signing-in': 'Signing in to Figma…', 'needs-user': 'Sign in to Figma in the browser window that opened (first time only)…', opening: 'Opening the file…', downloading: 'Downloading (Save local copy)…' };
  if (cmd === 'login') {
    const { signIn } = await import('../src/figma-link.mjs');
    try { const how = await signIn({ log: say, onStatus: s => status[s] && say(status[s]) }); say(how === 'session' ? 'Already signed in to Figma.' : 'Signed in to Figma. Link mode will reuse this session.'); process.exit(0); }
    catch (e) { say(e.message); process.exit(2); }
  }
  if (cmd === 'logout') {
    const { signOut, profileRoot } = await import('../src/figma-link.mjs');
    try {
      const removed = signOut({ browser: file });
      say(removed.length ? `Signed out: deleted ${removed.join(', ')}.\nThe next link-mode start (or openfig-mcp login) signs in again.` : `Nothing to delete: no link-mode browser profile${file ? ` matching "${file}"` : ''} in ${profileRoot()}.`);
      process.exit(0);
    } catch (e) { say(e.message); process.exit(2); }
  }
  if (!file) { console.error(HELP); process.exit(1); }
  const { isLink, fetchFigmaFile } = await import('../src/figma-link.mjs');
  if (cmd === 'fetch' && !isLink(file)) { say('fetch needs a Figma link: openfig-mcp fetch https://www.figma.com/design/<file key>/<file name>'); process.exit(1); }
  if (isLink(file)) {
    try {
      const r = await fetchFigmaFile(file, { log: say, onStatus: s => status[s] && say(status[s]) });
      say(`Fresh copy (${(r.size / 1e6).toFixed(1)} MB): ${r.path}`);
      if (cmd === 'fetch') { console.log(r.path); process.exit(0); }
      file = r.path;
    } catch (e) { say(e.message); process.exit(2); }
  }
  const f = await FigFile.open(file);
  try {
    if (cmd === 'frames') {
      for (const fr of f.listFrames({ query: arg })) console.log(`${fr.id.padEnd(10)} ${fr.kind.padEnd(13)} ${fr.size.padEnd(10)} ${fr.page}${fr.group ? ' / ' + fr.group : ''} / ${fr.name}${fr.flowStart ? '  ▶ ' + fr.flowStart : ''}`);
    } else if (cmd === 'export') {
      const r = await f.getFrame(arg, { outDir: out, textSizing: fluid ? 'fluid' : 'exact' });
      console.log(r.summary);
      console.log(`Exported to ${r.dir}`);
    } else if (cmd === 'render') {
      const { png, node } = await f.render(arg, { maxDim: max });
      const p = resolve(out || `${node.id.replace(':', '-')}.png`);
      writeFileSync(p, png); console.log(`Wrote ${p}`);
    } else if (cmd === 'tokens') {
      const t = f.tokens();
      if (asJson) { const { css, ...rest } = t; console.log(JSON.stringify(rest, null, 1)); } else console.log(t.css);
    } else if (cmd === 'components') {
      for (const c of f.components({ query: arg })) console.log(`${c.id.padEnd(10)} ${c.name} — ${c.variants} variant(s), used ${c.uses}× ${Object.entries(c.properties).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : v}`).join('; ')}`);
    } else if (cmd === 'search') {
      for (const h of f.search(arg)) console.log(`${h.id.padEnd(10)} ${h.type.padEnd(10)} ${h.name}${h.text ? ` "${h.text}"` : ''}  (${h.page}${h.path ? ' / ' + h.path : ''})`);
    } else if (cmd === 'flows') {
      console.log(JSON.stringify(f.flows(), null, 1));
    }
  } catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }
  process.exit(0);
}
