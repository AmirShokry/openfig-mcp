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
2. get_frame → the design data, taken directly from the file: summary (fonts, components + property values, tokens, hover/press/disabled states, animations, navigation/modals), spec.json and an HTML/CSS reproduction. Files: index.html, styles.css, tokens.css, fonts.css, spec.json, assets/ (SVG icons, images, fonts).
3. Build from the DATA, not from the HTML: the values in the summary and spec.json (every layer's box, auto-layout, padding, gap, colors, typography, text, component props) are exact. The HTML reproduction is a reference: its layout matches Figma, but a few Figma features have no exact CSS equivalent (angular/diamond gradients, gradient strokes, background blur, some blend modes) and are approximated there. Never estimate values from an image. Reuse the exported assets and tokens; write idiomatic components (flex layouts, semantic tags, the project's framework) instead of copying absolute positioning.
4. Tag the elements you build with the Figma ids (data-figma-id="<id>", the data-id values in the export / ids in spec.json) — at least the frame root, sections, components and text. When a UI library renders an element, tag the element that paints it (e.g. the dialog's paper/surface, not an outer wrapper).
5. UI LIBRARIES (MUI, AppKit, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…): the design wins over the library's defaults. For every library component you use, compare its defaults with the Figma values — corner radius, padding, height, gap, background, border, shadow, typography, icon size — and override each one that differs (e.g. a dialog whose surface is square by default but rounded in Figma). Make the overrides in the project's own code (theme overrides, the component's style props/classes, or a local wrapper component), never by editing node_modules or the library's files. Keep a list of every library default you overrode.
6. VERIFY at the end: run your implementation (dev server URL or an .html file) and call verify_implementation with the frame. It compares every tagged element with Figma's geometry and computed styles (radius, background, border, shadow, opacity, text style) and the page's pixels with the design, and lists what is off. Fix the listed items from the exact data and verify again until it reports a match (or only differences you can explain, e.g. fonts not installed).
7. Fonts: the export includes every design font found locally (fonts.css + assets/fonts). A missing font never blocks the work: it falls back to a system font. Keep going.
8. When you finish, tell the user: the UI library defaults you overrode (component, property, library default → Figma value, file changed) and any missing fonts (the response lists them with where to put the files).
Optional: render_frame returns a PNG for a quick visual overview; not needed to implement a frame.
Other tools: check_fonts, get_design_tokens (colors/typography/shadows/variables as CSS vars), list_components / get_component (variants + state CSS), search_nodes, get_prototype_flows, export_svg.`;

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
      for (const p of ws.discover()) { const f = await FigFile.open(p); try { f.findNode(frame); hits.push(f); } catch { } }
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
    outDir: z.string().optional().describe('Where to write the export. Default: <OS temp>/openfig-mcp/<file>/<frame>-<id>/ (outside the workspace). Pass a project folder (e.g. "src/assets/figma") to keep the files.'),
    maxChars: maxCharsArg,
    includeHtml: z.boolean().optional().describe('Include HTML/CSS inline in the response (default true).'),
    textSizing: z.enum(['exact', 'fluid']).optional().describe('exact (default): text boxes get the size Figma measured, so the layout matches the design exactly. fluid: text that hugs its content is sized by the browser (only exact with the same fonts).'),
  }, async ({ file, frame, outDir, maxChars = limit, includeHtml = true, textSizing }) => {
    const f = await open(file, frame);
    const r = await f.getFrame(frame, { outDir, maxChars, textSizing, roots: ws.roots });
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

  tool('render_frame', 'Optional: render a frame/node to a PNG for a visual overview (drawn from the file\'s own geometry and glyph outlines). Not needed for implementation: get_frame has the exact values.', {
    file: fileArg, frame: frameArg,
    maxSize: z.number().int().min(200).max(4096).optional().describe('Max width/height of the returned image in px (default 1600).'),
    outPath: z.string().optional().describe('Also save the PNG here.'),
  }, async ({ file, frame, maxSize = 1600, outPath }) => {
    const f = await open(file, frame);
    const { png, node, fontWarning: fw } = await f.render(frame, { maxDim: maxSize, roots: ws.roots });
    if (outPath) { const { writeFileSync, mkdirSync } = await import('fs'); const { dirname } = await import('path'); mkdirSync(dirname(resolve(outPath)), { recursive: true }); writeFileSync(resolve(outPath), png); }
    return {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: `Rendered "${node.name}" (${node.id}, ${Math.round(node.size.x)}×${Math.round(node.size.y)}).${fw ? ` ${fw}` : ''} Note: this is an approximate render by openfig; small differences from Figma are expected.${outPath ? ` Saved to ${resolve(outPath)}` : ''}` },
      ]
    };
  });

  tool('verify_implementation', 'Verify your implementation against the Figma design. Opens the page (URL or .html file) in Edge/Chrome, compares every element tagged data-figma-id="<Figma id>" with the position and size Figma stored and its computed style with Figma\'s (corner radius, background, border, shadow, opacity, text color/size/weight/line height/letter spacing — catches UI-library defaults overriding the design), checks the text, and compares the page pixels with the design. Lists what is off. Call it at the end, fix, and call it again until it matches.', {
    file: fileArg, frame: frameArg,
    target: z.string().describe('Where your implementation runs: a URL (e.g. "http://localhost:5173/login") or a path to an .html file.'),
    selector: z.string().optional().describe('CSS selector of the element that represents the frame (default: [data-figma-id="<frame id>"], else the first element in <body>).'),
    tolerance: z.number().min(0).optional().describe('Allowed difference in px (default 0.5).'),
    waitMs: z.number().int().min(0).optional().describe('Extra time to wait after load (animations, data), in ms.'),
    outDir: z.string().optional().describe('Where to write implementation.png, design.png and diff.png (default: next to the frame export in the OS temp dir).'),
  }, async ({ file, frame, target, selector, tolerance, waitMs, outDir }) => {
    const f = await open(file, frame);
    const { verifyImplementation, verifyReport } = await import('./verify.mjs');
    const { exportRoot } = await import('./api.mjs');
    const dir = outDir || join(exportRoot(), 'verify', String(frame).replace(/[^a-z0-9]+/gi, '-').slice(0, 60));
    const r = await verifyImplementation(f, frame, target, { selector, tolerance, waitMs, outDir: dir });
    return text(verifyReport(r));
  });

  tool('check_fonts', 'List the fonts a frame (or the whole file) needs, the font file found for each (project fonts/ folder, OPENFIG_MCP_FONT_DIRS or installed fonts), and which are missing (those fall back to system fonts; mention them to the user when you finish).', {
    file: fileArg,
    frame: z.string().optional().describe('Frame/node (id, Figma URL or name). Omit for every font used in the file.'),
  }, async ({ file, frame }) => {
    await refreshRoots();
    const f = await open(file, frame);
    const r = f.checkFonts(frame, { roots: ws.roots });
    const lines = [`# Fonts ${frame ? `for "${frame}"` : `in ${f.doc.name}`}`, ''];
    for (const l of r.located) lines.push(`- ${l.family} ${l.style}: ${l.file ? `found (${l.source === 'system' ? 'installed' : l.source === 'env' ? 'OPENFIG_MCP_FONT_DIRS' : 'project fonts'}) ${l.file}` : 'MISSING'}`);
    lines.push('', `Searched: ${[...r.dirs.project, ...r.dirs.env].join(', ') || '(no project font folders)'} and the fonts installed on this machine.`);
    if (r.warning) lines.push('', r.warning);
    return text(lines.join('\n'));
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
    const r = await f.getFrame(node, { outDir, maxChars, roots: ws.roots });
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
  }, ({ frame, file, stack }) => ({
    messages: [{
      role: 'user', content: {
        type: 'text', text:
          `Implement the Figma frame "${frame}"${file ? ` from ${file}` : ''}${stack ? ` using ${stack}` : ' using this project\'s framework and conventions'}.\n` +
          `1. Call get_frame for it. Build from its data — the summary and spec.json hold the exact values from the file (boxes, auto-layout, padding, gap, colors, typography, text, component props). Use the HTML reproduction only as a reference; it approximates a few effects CSS can't express.\n2. Reuse the exported assets (SVG icons, images, fonts) from the export folder and the tokens from tokens.css (map them to the project's theme).\n3. Build reusable components for repeated Figma components (see "Components used") and implement the hover/active/disabled states and animations listed in the summary.\n4. Use flexbox/grid layouts where the design uses auto-layout; keep exact spacing, sizes, colors and typography.\n5. If you use a UI library's components (MUI, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…), check each one's defaults against the Figma values (radius, padding, height, gap, background, border, shadow, typography, icon size) and override every default that differs, in the project's own code (theme overrides, style props/classes or a local wrapper), never in node_modules or the library's files. Note each override.\n6. Put data-figma-id="<Figma id>" on the elements you build (the data-id values in the export): the frame root, sections, components and text. For library components, put it on the element that paints the component (e.g. the dialog's paper, not its outer wrapper).\n7. Run your implementation and call verify_implementation with this frame and its URL or .html file. Fix everything it lists (geometry and styles) using the exact data, and verify again until it reports a match.\n8. When you finish, tell the user which UI library defaults you overrode (component, property, library default → Figma value, file changed) and, if the summary lists missing fonts, which fonts to add and where (keep the fallback meanwhile).`
      }
    }]
  }));

  return server;
}
