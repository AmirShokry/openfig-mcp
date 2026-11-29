// MCP server exposing .fig files as LLM-ready design data.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { existsSync, readdirSync, statSync } from 'fs';
import { isAbsolute, join, resolve, basename } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { FigFile } from './api.mjs';
import { Converter, variantStates } from './convert.mjs';
import { idOf } from './util.mjs';

const PKG = createRequire(import.meta.url)('../package.json');

/** Default character budget for one tool response. Override with --max-chars, OPENFIG_MCP_MAX_CHARS or per call. */
export const DEFAULT_MAX_CHARS = 40000;
export const MIN_MAX_CHARS = 2000;

/** Resolve the response budget: explicit option, then OPENFIG_MCP_MAX_CHARS, then the default. Accepts "120000", "120k", "120_000". */
export function resolveMaxChars(value = process.env.OPENFIG_MCP_MAX_CHARS) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_CHARS;
  const n = Math.floor(Number(String(value).trim().replace(/[_,\s]/g, '').replace(/k$/i, '000')));
  if (!Number.isFinite(n) || n < MIN_MAX_CHARS) throw new Error(`Invalid max chars "${value}": use a number of at least ${MIN_MAX_CHARS} (e.g. 40000 or 120k)`);
  return n;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'figma-export', '.cache', 'coverage', 'fixtures', '__fixtures__']);

/** Resolves which .fig file a tool call refers to. */
export class Workspace {
  constructor({ paths = [], cwd = process.cwd() } = {}) {
    this.cwd = cwd;
    this.files = []; this.dirs = []; this.pending = [];
    for (const p of paths) {
      const abs = resolve(cwd, p);
      if (existsSync(abs)) this.add(abs);
      else if (!isAbsolute(p)) this.pending.push(p); // e.g. "design.fig": retried against the client's workspace roots
      else process.stderr.write(`[openfig-mcp] warning: path not found: ${abs}\n`);
    }
    this.roots = [];
  }
  add(abs) { (statSync(abs).isDirectory() ? this.dirs : this.files).push(abs); }
  setRoots(uris) {
    this.roots = uris.map(u => { try { return u.startsWith('file:') ? fileURLToPath(u) : u; } catch { return null; } }).filter(Boolean);
    this.pending = this.pending.filter(p => {
      const hit = this.roots.map(r => resolve(r, p)).find(a => existsSync(a));
      if (hit) this.add(hit);
      return !hit;
    });
  }
  searchDirs() { const s = [...this.dirs, ...this.roots]; if (!s.length) s.push(this.cwd); return [...new Set(s)]; }
  discover(limit = 200) {
    const found = new Set(this.files);
    const walk = (d, depth) => {
      if (found.size >= limit) return;
      let entries; try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) { if (depth < 5 && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(d, e.name), depth + 1); }
        else if (/\.fig$/i.test(e.name)) found.add(join(d, e.name));
      }
    };
    for (const d of this.searchDirs()) walk(d, 0);
    return [...found];
  }
  resolve(file) {
    if (file) {
      const f = String(file).trim().replace(/^["']|["']$/g, '');
      if (isAbsolute(f) && existsSync(f)) return f;
      for (const base of [...this.searchDirs(), this.cwd]) { const p = resolve(base, f); if (existsSync(p) && statSync(p).isFile()) return p; }
      const all = this.discover();
      const q = basename(f).toLowerCase().replace(/\.fig$/, '');
      const hits = all.filter(p => basename(p).toLowerCase().includes(q));
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`"${file}" matches several files:\n${hits.map(h => '  ' + h).join('\n')}`);
      throw new Error(`Could not find "${file}". Known .fig files:\n${all.map(h => '  ' + h).join('\n') || '  (none found — pass an absolute path)'}`);
    }
    if (this.files.length === 1) return this.files[0];
    // a relative path from the args that wasn't found in cwd or the roots: search for it by name
    if (this.pending.length === 1 && !this.files.length && !this.dirs.length) return this.resolve(this.pending[0]);
    const all = this.discover();
    if (all.length === 1) return all[0];
    if (!all.length) throw new Error(`No .fig file found in ${this.searchDirs().join(', ')}. Pass "file" with a path to a .fig file.`);
    throw new Error(`Several .fig files available — pass "file" (name or path):\n${all.map(h => '  ' + h).join('\n')}`);
  }
}

const text = s => ({ content: [{ type: 'text', text: s }] });
const json = o => text(JSON.stringify(o, null, 1));
const fail = e => ({ content: [{ type: 'text', text: `Error: ${e.message || e}` }], isError: true });
const fileArg = z.string().optional().describe('Path or name of the .fig file. Optional when the workspace has exactly one .fig file or one was passed on the command line.');
const frameArg = z.string().describe('Frame/node to use: a node id like "1:234", a Figma URL containing node-id=1-234, or the frame name (e.g. "MacBook Pro 14\\" - 4", "Login").');

const INSTRUCTIONS = `openfig-mcp reads Figma .fig files locally (no Figma API token) and returns design data ready for implementation.
Typical workflow:
1. list_frames → pick the screen/frame (ids look like "1:234"; Figma URLs with node-id also work).
2. get_frame → summary (fonts, components, tokens, hover/press states, animations, navigation/modals) + HTML/CSS reproduction. It also writes index.html, styles.css, tokens.css, spec.json, preview.png and assets/ (SVG icons, images) to disk — reference those asset files directly and read the files for full detail.
3. render_frame to SEE the design (PNG) and compare with your implementation.
Other tools: get_design_tokens (colors/typography/shadows/variables as CSS vars), list_components / get_component (variants + state CSS), search_nodes, get_prototype_flows, export_svg.
Treat the generated HTML as a precise reference for sizes, spacing, colors and structure; rewrite it into idiomatic components (flex layouts, semantic tags, the project's framework) rather than copying absolute positioning verbatim.`;

export function createServer({ paths = [], cwd, maxChars } = {}) {
  const ws = new Workspace({ paths, cwd });
  const limit = resolveMaxChars(maxChars);
  const pkg = { name: PKG.name, version: PKG.version };
  const server = new McpServer(pkg, { instructions: INSTRUCTIONS, capabilities: { logging: {} } });

  let rootsLoaded = false;
  async function refreshRoots() {
    if (rootsLoaded) return;
    rootsLoaded = true;
    try {
      if (server.server.getClientCapabilities()?.roots) {
        const { roots } = await server.server.listRoots();
        ws.setRoots(roots.map(r => r.uri));
      }
    } catch { /* client without roots support */ }
  }
  /** Open the file the call refers to. With no file and several candidates, pick the one containing `frame`. */
  async function open(file, frame) {
    await refreshRoots();
    try { return await FigFile.open(ws.resolve(file)); }
    catch (e) {
      if (file || !frame || !/Several \.fig files/.test(e.message)) throw e;
      const hits = [];
      for (const p of ws.discover()) { const f = await FigFile.open(p); try { f.findNode(frame); hits.push(f); } catch {} }
      if (hits.length === 1) return hits[0];
      throw hits.length ? new Error(`"${frame}" exists in several files — pass "file":\n${hits.map(h => '  ' + h.path).join('\n')}`) : e;
    }
  }
  /** Keep every text part within the response budget (images are not counted). */
  const cap = (res, max) => {
    for (const c of res?.content || []) {
      if (c.type === 'text' && c.text.length > max) {
        const note = `\n\n… truncated at ${max} characters (response limit). Ask for a smaller node, pass a larger maxChars, or read the files written to disk.`;
        c.text = c.text.slice(0, Math.max(0, max - note.length)) + note;
      }
    }
    return res;
  };
  const tool = (name, description, shape, fn) => server.registerTool(name, { description, inputSchema: shape }, async args => {
    try { return cap(await fn(args), args?.maxChars || limit); } catch (e) { return fail(e); }
  });
  const maxCharsArg = z.number().int().min(MIN_MAX_CHARS).max(5_000_000).optional().describe(`Character budget for this response (server default ${limit}). Raise it for large-context models, lower it for small ones. Full files are always written to disk.`);

  tool('list_fig_files', 'List the Figma .fig files available in the workspace (or passed on the command line).', {}, async () => {
    await refreshRoots();
    const files = ws.discover();
    return text(files.length ? files.map(f => `- ${f}  (${(statSync(f).size / 1e6).toFixed(1)} MB)`).join('\n') : `No .fig files found under ${ws.searchDirs().join(', ')}`);
  });

  tool('list_frames', 'List the pages and top-level frames (screens, component sets, frames) in a .fig file, with ids, sizes and prototype flow starting points.', {
    file: fileArg, maxChars: maxCharsArg,
    page: z.string().optional().describe('Only this page (name or id).'),
    query: z.string().optional().describe('Filter by frame/section/page name.'),
    includeComponents: z.boolean().optional().describe('Include component sets/components placed on pages (default true).'),
  }, async ({ file, page, query, includeComponents }) => {
    const f = await open(file);
    const frames = f.listFrames({ page, query, includeComponents });
    const pages = f.doc.pages().map(p => p.name);
    const lines = [`File: ${f.path}`, `Pages: ${pages.join(', ')}`, `${frames.length} frames:`];
    let last = null;
    for (const fr of frames) {
      const g = `${fr.page}${fr.group ? ' / ' + fr.group : ''}`;
      if (g !== last) { lines.push(`\n## ${g}`); last = g; }
      lines.push(`- ${fr.id}  ${fr.kind.padEnd(13)} "${fr.name}"  ${fr.size}${fr.flowStart ? `  ▶ prototype start (${fr.flowStart})` : ''}`);
    }
    return text(lines.join('\n'));
  });

  tool('get_frame', 'Convert a frame/screen/component (any node) into implementation-ready design data: summary of fonts, components + variants, design tokens, hover/active states, auto-playing animations, navigation and modals, plus an HTML+CSS reproduction. Writes index.html, styles.css, tokens.css, spec.json, DESIGN.md, preview.png and assets/ (SVG icons, images) to disk.', {
    file: fileArg,
    frame: frameArg,
    outDir: z.string().optional().describe('Where to write the export (default: <fig folder>/figma-export/<frame>-<id>/).'),
    maxChars: maxCharsArg,
    includeHtml: z.boolean().optional().describe('Include HTML/CSS inline in the response (default true).'),
  }, async ({ file, frame, outDir, maxChars = limit, includeHtml = true }) => {
    const f = await open(file, frame);
    const r = await f.getFrame(frame, { outDir, maxChars });
    const out = [r.summary];
    if (r.sections.length > 1) {
      out.push(`## Top-level sections (call get_frame on an id to drill in)\n${r.sections.map(s => `- ${s.id} "${s.name}" (${s.type}, ${s.nodes} nodes) ${s.box}`).join('\n')}`);
    }
    if (includeHtml) {
      out.push(`## tokens.css\n\`\`\`css\n${r.tokensCss}\`\`\``);
      out.push(`## styles.css\n\`\`\`css\n${r.css}\n\`\`\``);
      out.push(`## index.html (body)${r.truncatedDepth ? ` — collapsed below depth ${r.truncatedDepth} to fit; full HTML in ${r.files.html}` : ''}\n\`\`\`html\n${r.html}\n\`\`\``);
    }
    return text(out.join('\n\n'));
  });

  tool('render_frame', 'Render a frame/node to a PNG image so you can see the design. Returns the image (and saves it if outPath is given).', {
    file: fileArg, frame: frameArg,
    maxSize: z.number().int().min(200).max(4096).optional().describe('Max width/height of the returned image in px (default 1600).'),
    outPath: z.string().optional().describe('Also save the PNG here.'),
  }, async ({ file, frame, maxSize = 1600, outPath }) => {
    const f = await open(file, frame);
    const { png, node, fontWarning: fw } = await f.render(frame, { maxDim: maxSize });
    if (outPath) { const { writeFileSync, mkdirSync } = await import('fs'); const { dirname } = await import('path'); mkdirSync(dirname(resolve(outPath)), { recursive: true }); writeFileSync(resolve(outPath), png); }
    return { content: [
      { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
      { type: 'text', text: `Rendered "${node.name}" (${node.id}, ${Math.round(node.size.x)}×${Math.round(node.size.y)}).${fw ? ` ${fw}` : ''} Note: this is an approximate render by openfig; small differences from Figma are expected.${outPath ? ` Saved to ${resolve(outPath)}` : ''}` },
    ] };
  });

  tool('get_design_tokens', 'Get the design tokens of the file: color, text (typography), effect (shadow) styles and Figma variables (collections with modes, e.g. light/dark). Returns CSS custom properties + typography classes, or JSON.', {
    file: fileArg,
    format: z.enum(['css', 'json']).optional().describe('css (default) or json'), maxChars: maxCharsArg,
  }, async ({ file, format = 'css' }) => {
    const f = await open(file);
    const t = f.tokens();
    if (format === 'json') { const { css, ...rest } = t; return json(rest); }
    return text(`${t.colors.length} colors, ${t.typography.length} text styles, ${t.shadows.length} effects, ${t.variables.reduce((a, c) => a + c.variables.length, 0)} variables\n\n\`\`\`css\n${t.css}\`\`\``);
  });

  tool('list_components', 'List components and component sets (with variant properties like State=Hover, Size=lg) and how often they are used.', {
    file: fileArg, query: z.string().optional().describe('Filter by component name.'), maxChars: maxCharsArg,
  }, async ({ file, query }) => {
    const f = await open(file);
    const list = f.components({ query });
    return text(list.slice(0, 300).map(c => `- ${c.id} "${c.name}" ${c.kind}, ${c.variants} variant(s), used ${c.uses}×${c.interactive ? ', has interactions' : ''}${Object.keys(c.properties).length ? `\n    props: ${Object.entries(c.properties).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : v}`).join('; ')}` : ''}${c.description ? `\n    ${c.description}` : ''}`).join('\n') + (list.length > 300 ? `\n… ${list.length - 300} more (use query)` : ''));
  });

  tool('get_component', 'Get one component / component set: every variant with its properties, the CSS differences between interactive states (hover, pressed, …) and an HTML/CSS reproduction of the variants. Also writes an export folder like get_frame.', {
    file: fileArg, component: z.string().describe('Component (set) name or id, e.g. "Button".'), outDir: z.string().optional(), maxChars: maxCharsArg,
  }, async ({ file, component, outDir, maxChars = limit }) => {
    const f = await open(file, component);
    const doc = f.doc;
    let node;
    try { node = f.findNode(component); } catch { node = null; }
    if (!node || !(node.isStateGroup || node.type === 'SYMBOL')) {
      const q = component.toLowerCase();
      const cands = doc.nodes.filter(n => (n.isStateGroup || (n.type === 'SYMBOL' && !doc.componentSet(n))) && n.name.toLowerCase() === q);
      node = cands.find(n => !doc.isInternal(n)) || cands[0] || doc.nodes.find(n => (n.isStateGroup || n.type === 'SYMBOL') && n.name.toLowerCase().includes(q));
    }
    if (!node) throw new Error(`Component "${component}" not found. Use list_components.`);
    const variants = node.isStateGroup ? doc.children(node).filter(c => c.type === 'SYMBOL') : [node];
    const conv = new Converter(doc);
    for (const v of variants) conv.components.set(idOf(v), { name: doc.componentName(v), setId: idOf(node), symbolId: idOf(v), variant: doc.variantProps(v), uses: 0 });
    const states = variantStates(doc, conv);
    const lines = [`# Component "${node.name}" (${idOf(node)}) — ${variants.length} variant(s)${doc.isInternal(node) ? ' — from a library (internal canvas)' : ''}`];
    const props = {};
    for (const d of node.componentPropDefs || []) if (!d.isDeleted) props[d.name.replace(/#.*$/, '')] = d.type;
    if (Object.keys(props).length) lines.push(`Properties: ${Object.entries(props).map(([k, v]) => `${k} (${v})`).join(', ')}`);
    lines.push(`\n## Variants`);
    for (const v of variants) lines.push(`- ${idOf(v)}  ${Object.entries(doc.variantProps(v) || { name: v.name }).map(([k, x]) => `${k}=${x}`).join(', ')}  ${Math.round(v.size.x)}×${Math.round(v.size.y)}`);
    if (states.length) {
      lines.push(`\n## Interaction states`);
      for (const s of states) lines.push(`- ${s.triggerText || s.trigger}${s.pseudo ? ` (${s.pseudo.join(', ')})` : ''}: [${Object.entries(s.via || s.from).map(([k, x]) => `${k}=${x}`).join(', ')}] → [${Object.entries(s.to).map(([k, x]) => `${k}=${x}`).join(', ')}] ${s.transition || ''} ${s.durationMs ? s.durationMs + 'ms' : ''} ${s.easing || ''}${s.shows ? `\n    shows: ${s.shows.join(', ')}` : ''}${s.hides ? `\n    hides: ${s.hides.join(', ')}` : ''}\n    ${JSON.stringify(s.changes).slice(0, 600)}`);
    }
    const r = await f.getFrame(node, { outDir, maxChars });
    lines.push(`\n## Export\n${r.dir}\n\n## styles.css\n\`\`\`css\n${r.css}\n\`\`\`\n\n## HTML${r.truncatedDepth ? ` (collapsed below depth ${r.truncatedDepth}; full: ${r.files.html})` : ''}\n\`\`\`html\n${r.html}\n\`\`\``);
    return text(lines.join('\n'));
  });

  tool('search_nodes', 'Find layers by name or text content (e.g. "Sign in", "logo", "price"). Returns ids you can pass to get_frame/render_frame/export_svg.', {
    file: fileArg, query: z.string(), limit: z.number().int().optional(), maxChars: maxCharsArg,
  }, async ({ file, query, limit = 50 }) => {
    const f = await open(file);
    const hits = f.search(query, { limit });
    return text(hits.length ? hits.map(h => `- ${h.id} ${h.type} "${h.name}"${h.text ? ` text="${h.text}"` : ''}  in ${h.page}${h.path ? ' / ' + h.path : ''}`).join('\n') : 'No matches.');
  });

  tool('get_prototype_flows', 'Prototype navigation graph: flow starting points and every click/hover/timer link between screens, overlays (modals) and URLs.', { file: fileArg, maxChars: maxCharsArg }, async ({ file }) => {
    const f = await open(file);
    const { starts, edges } = f.flows();
    return text([`## Flows\n${starts.map(s => `- "${s.flow}" starts at "${s.start}" (${s.startId})`).join('\n') || '(none)'}`,
      `## Links (${edges.length})\n${edges.slice(0, 300).map(e => `- [${e.fromScreen}] "${e.fromNode}": ${e.text}`).join('\n')}`].join('\n\n'));
  });

  tool('export_svg', 'Export a node (icon, logo, illustration, vector) as SVG markup; optionally save it to a file.', {
    file: fileArg, node: frameArg, outPath: z.string().optional(), maxChars: maxCharsArg,
  }, async ({ file, node, outPath, maxChars = limit }) => {
    const f = await open(file, node);
    const svg = await f.svg(node);
    if (outPath) { const { writeFileSync, mkdirSync } = await import('fs'); const { dirname } = await import('path'); mkdirSync(dirname(resolve(outPath)), { recursive: true }); writeFileSync(resolve(outPath), svg); }
    return text(outPath ? `Saved ${svg.length} bytes to ${resolve(outPath)}\n\n${svg.slice(0, 4000)}` : svg.length > maxChars ? svg.slice(0, maxChars - 200) + '\n<!-- truncated at the response limit: pass outPath to save the full SVG, or a larger maxChars -->' : svg);
  });

  server.registerPrompt('implement_frame', {
    description: 'Implement a Figma frame from a .fig file in this project',
    argsSchema: { frame: z.string().describe('Frame name, id or Figma URL'), file: z.string().optional().describe('.fig file (optional)'), stack: z.string().optional().describe('e.g. "React + Tailwind"') },
  }, ({ frame, file, stack }) => ({ messages: [{ role: 'user', content: { type: 'text', text:
    `Implement the Figma frame "${frame}"${file ? ` from ${file}` : ''}${stack ? ` using ${stack}` : ' using this project\'s framework and conventions'}.\n` +
    `1. Call get_frame for it (and render_frame to see it).\n2. Reuse the exported assets (SVG icons, images) from the export folder and the tokens from tokens.css (map them to the project's theme).\n3. Build reusable components for repeated Figma components (see "Components used") and implement the hover/active states and animations listed in the summary.\n4. Use flexbox/grid layouts instead of absolute positioning where the design uses auto-layout; keep exact spacing, sizes, colors and typography.\n5. Render your result and compare against preview.png; fix differences.` } }] }));

  return server;
}
