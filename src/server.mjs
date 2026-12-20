// MCP server exposing .fig files as LLM-ready design data.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { isAbsolute, join, resolve, basename } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { FigFile, exportRoot } from './api.mjs';
import { Converter, variantStates } from './convert.mjs';
import { idOf, safePath } from './util.mjs';
import { ensureServer, stopAll, runningServers } from './processes.mjs';
import { harnessGuide, freePort, HARNESS_DIR } from './harness.mjs';
import { findVerificationLeftovers, leftoversReport } from './cleanup.mjs';

const PKG = createRequire(import.meta.url)('../package.json');

/** Default character budget for one tool response. Override with --max-chars, OPENFIG_MCP_MAX_CHARS or per call. */
export const DEFAULT_MAX_CHARS = 100000;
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
const frameArg = z.string().describe('Frame/node to use: a node id like "1:234" (a layer inside an instance: "I1:234;5:67"), a Figma URL containing node-id=1-234 (or node-id=I1-234%3B5-67), or the frame name (e.g. "MacBook Pro 14\\" - 4", "Login").');

// The last pass before the work is done: everything to compare with the design, from what the browser
// computes (global CSS, resets, a root font-size or a UI library can override what the code says).
const FINAL_CHECK = `FINAL CHECK, after verify_implementation reports no more differences and before the cleanup: go through EVERY element of the frame (not only the ones verify_implementation listed) and compare it with the values in the summary and spec.json. Compare what the browser computes on the real page, with the app's global styles applied (computed styles / the rendered page), not what the code says: global CSS, CSS resets, a root font-size, an inherited style or a UI library's defaults can override it. Tag elements with data-figma-id so verify_implementation compares them, and pass "steps" to reach each state. Check:
   - Spacing: every vertical and horizontal gap between siblings, every padding, the alignment along and across each auto-layout (gap, padding, justify / align in spec.json). No stray margins from p, h1–h6, ul, button or a library's defaults.
   - Sizes: the width and height of every box; fixed, hug or fill (stretches with its parent or not); min / max sizes; the aspect ratio of images and icons.
   - Text, for every text: the font family really drawn (not a fallback), size, weight, style (italic), line height, letter spacing, color, alignment, case (uppercase…), decoration (underline / strike-through; links' default underline removed unless the design has it), number of lines and where it wraps, truncation (ellipsis / line clamp), white space and line breaks.
   - Fills: background colors, gradients (type, angle, stops), image fills (cover / contain / crop, position, never stretched), opacity, blend modes.
   - Strokes: width on each side (a bottom-only divider is not a full border), color, dashes, inside / center / outside (border vs outline vs inset shadow), corner radius on each corner.
   - Effects: every shadow (x, y, blur, spread, color, inset, how many), layer blur and background blur.
   - Icons and images: all present, the right ones, their size, color and alignment; none broken.
   - States: every state in the summary and every variant of the components used: hover, pressed / active, focus and focus-visible, disabled, selected / checked, visited links, open / closed, error, empty, loading. Each with its own colors, borders, shadows, icons and text, and the transition's duration and easing. Check them one by one: run verify_implementation on the frame with steps that reach the state (hover, click, focus, fill, press…); the elements in that state are then listed as differing from the default frame: compare their page values with the state's values in the summary / get_component (e.g. the hover background), not with the default. When a whole frame or variant shows the state (a modal open, a tab selected), verify against that frame instead.
   - Interactions: every click, navigation, overlay / modal, scroll-to and link in the summary is wired: it goes to the right screen or route and opens the right modal. A link to a screen that isn't built yet still gets wired (to its route / URL, or a handler named after that screen) and goes in your final message, never left as a dead button. Clickable elements have cursor: pointer and are real buttons or links (reachable with Tab).
   - Overflow and scrolling: content clipped where Figma clips it; scroll containers scroll in the right direction; sticky and fixed elements stay put; nothing spills out of its box or makes the page scroll sideways.
   - The page: no broken images, no failed requests (fonts, images, styles), no errors in the console (verify_implementation lists them under "Page problems").
   - Text styles: a text style's line height is laid out in whole pixels (16px at 140% is 22px): use the line heights the export gives, not your own conversion.
   Fix what differs and verify again. In your final message, list anything you couldn't match and why.`;

const INSTRUCTIONS = `openfig-mcp reads Figma .fig files locally (no Figma API token) and returns design data ready for implementation.
Workflow for implementing a frame (a screen, page or component) — every step, in this order:
1. FIND it: list_frames → the frame's id (ids look like "1:234"; Figma URLs with node-id also work).
   FIGMA LINKS: pass a figma.com link (or its node-id) to the tools as the frame, as it is: they find that node in the .fig, a layer inside an instance included. Don't open or fetch the link yourself: the page needs a Figma login and gives you nothing to build from, and the words in a URL are a file name, not a description of the design. If the node isn't in the .fig, the error says what to try (the frame's name, search_nodes, or asking the user for the right .fig).
2. READ it: get_frame → the design data, taken directly from the file. Everything its summary lists is part of the work: the states of its components (hover, pressed, a menu opening, a search field: variants drawn outside the frame, each with its id), animations, navigation and the overlays / modals it opens.
   SEARCH the file for the rest of the screen: the same screen at other widths or in other states (frames named like it: list_frames with a word of its name as query) and parts drawn next to it on the canvas (a menu, dropdown, modal, toast, side panel, a component's states: list_frames gives every frame's position and number of prototype links). Build what belongs to the screen; leave out what doesn't (a color palette, notes, another screen nobody asked for) and say so at the end.
3. BUILD from the DATA, not from the HTML: get_frame returns the summary, spec.json and an HTML/CSS reproduction (files: index.html, styles.css, tokens.css, fonts.css, spec.json, assets/ with SVG icons, images and fonts). The values in the summary and spec.json (every layer's box, auto-layout, padding, gap, colors, typography, text, component props) are exact. The HTML reproduction is a reference: its layout matches Figma, but a few Figma features have no exact CSS equivalent (angular/diamond gradients, gradient strokes, background blur, some blend modes) and are approximated there. Never estimate values from an image. Reuse the exported assets and tokens; write idiomatic components (flex layouts, semantic tags, the project's framework) instead of copying absolute positioning.
   LARGE FRAMES (get_frame lists the sections to build one by one, or the HTML isn't inlined): build section by section — get_frame each section id, build it, verify it — not from a collapsed outline.
   STATES AND INTERACTIONS: hover / pressed / focus states → CSS with the transition's duration and easing; click states (a menu opening, a tab, a toggle, a search field) → JavaScript that switches to the variant's layout (get_frame the variant id for it); overlays → open / close with their position, backdrop and animation; auto-playing animations (carousels); sticky / fixed parts; every link and navigation wired (to its route or URL, even for a screen that isn't built yet).
4. TAG every element you build with its Figma id (data-figma-id="<id>", the data-id values in the export / ids in spec.json): every text, every section, every box that paints something (background, border, shadow, image) and each component instance; in a component used several times, pass the id in as a prop. Verification only checks tagged elements and lists the untagged ones. When a UI library renders an element, tag the element that paints it (e.g. the dialog's paper/surface, not an outer wrapper). The tags are temporary, for verification only: add them in one place per element and nothing else (no other debug attributes or ids); remove them in step 8.
   COMMENTS: don't mention Figma in the code. No comments like "// Figma: border 1px", "/* from figma */", "# figma", "<!-- Figma frame -->", and no Figma ids or layer names in comments, class names or variable names. Write the code as if it were hand-written for the project; only comment where the code itself needs explaining, as you normally would.
5. UI LIBRARIES (MUI, AppKit, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…): the design wins over the library's defaults. For every library component you use, compare its defaults with the Figma values — corner radius, padding, height, gap, background, border, shadow, typography, icon size — and override each one that differs (e.g. a dialog whose surface is square by default but rounded in Figma). Make the overrides in the project's own code (theme overrides, the component's style props/classes, or a local wrapper component), never by editing node_modules or the library's files. Keep a list of every library default you overrode.
   PROJECT THEME: if the project already has theme keys (a Tailwind theme / @theme block, CSS custom properties, a MUI/Chakra/Mantine/styled-components theme object, design-token JSON, SCSS variables, ..etc), try to map the design's tokens to them instead of adding new ones: for each value in tokens.css and the summary (colors, spacing, radius, font sizes and weights, line heights, shadows), find the project key with the same value (colors compared as hex/rgba, sizes in px/rem) and use that key in the code. Add a new key only for a value the theme doesn't have, in the theme's own file and naming style, and never hard-code a value the theme already has. Tell the user which new keys you added.
6. VERIFY EVERY PART, IN THE PAGE IT IS ON: call verify_implementation on the page where your code was inserted or edited, rendered the way the app renders it: its route on the running app, with the app's global styles (reset, base styles for body / a / button / headings, fonts, theme, the CSS framework's base, the UI library's CSS), its layout and its providers. Global rules, a parent component or a UI library can override what you wrote, and the elements around yours (tagged or not) shape their computed styles: verify_implementation reads the computed styles of the page it opens, so it only sees them on the real page. Never verify a copy of the screen, a separate test page or a component rendered on its own while the real page can be opened. Pass an .html file, or the dev server URL of that route plus "command" (e.g. "npm run dev") — the tool starts that server once, reuses it for every verification and is stopped by finish_verification in step 8. Don't start dev servers, preview servers or watchers in background terminals for this. A component used inside a page: verify it on that page, with "selector" = its element.
   Then verify each state, overlay and other width or part you built: frame = the variant / overlay / frame id, "steps" (hover / click / focus / fill / press…) to reach it, and for a component state the component's element as "selector".
   Page behind a login, or needing a backend or data you don't have? Call get_preview_harness: it says how to render that whole page in a harness, with the app's global styles, layout and providers and only the login, backend and data mocked, in whatever framework or language the project uses.
   verify_implementation compares every tagged element with Figma's geometry and computed styles (radius, background, border, shadow, opacity, text style; for a text, the style of the element that draws it), checks the texts and fonts, compares the page's pixels with the design and says where they differ. For a style that differs it names the CSS rule the page's value comes from (a global element rule, a reset, a library's class, an inherited style). Fix what it lists from the exact data and verify again until it reports "Result: matches the design" (or only differences you can explain, e.g. a font that isn't installed).
   ${FINAL_CHECK}
7. Fonts: the export includes every design font found locally (fonts.css + assets/fonts). A missing font never blocks the work: it falls back to a system font. Keep going.
8. BEFORE YOU MARK THE IMPLEMENTATION COMPLETE: remove everything you added only for verification. Keep a list of every file you create or edit as you work. After the final verification, remove from your own changes every data-figma-id (and similar) attribute and every comment that mentions Figma, delete the preview harness folder (.openfig-harness) if you made one, and stop any process you started yourself. Then call finish_verification with that list of files: it stops the servers the tool started, reports any attribute or Figma comment still in those files (it changes nothing). Remove the leftovers you added, leave anything that was already in the code before your work, and call it again until it reports clean. Never mark the work complete with verification attributes, Figma comments, a harness or servers left behind.
9. When you finish, tell the user: what you built (the frame, its states and overlays, the other widths and parts you found) and anything you left out (with why: screens not asked for, links to screens not built yet), the UI library defaults you overrode (component, property, library default → Figma value, file changed) and any missing fonts (the response lists them with where to put the files).
Long responses: a response that ends with "… TRUNCATED: characters X–Y of Z shown" continues; call read_more with the cursor it gives (and again with each new cursor) until it says it is the end, or open the full response file it names. Don't assume a truncated response is complete.
Optional: render_frame returns a PNG for a quick visual overview; not needed to implement a frame.
Other tools: get_outline (compact layer tree with sizes and positions), read_more, get_preview_harness, finish_verification, check_fonts, get_design_tokens (colors/typography/shadows/variables as CSS vars), list_components / get_component (variants + state CSS), search_nodes, get_prototype_flows, export_svg.`;

const FINISH_NOTE = 'When the implementation matches (your last verification): remove the data-figma-id attributes and any Figma comments you added, delete the preview harness folder if you made one, then call finish_verification with the list of files you created or edited. It stops the servers started for verification and reports anything left; call it until it reports clean, before you mark the work complete.';

// ---------------------------------------------------------------- long responses, read in parts
// A text response over the budget is written in full to <export dir>/responses/<id>.txt and returned in
// parts: each part ends with a cursor ("<id>:<offset>") that read_more continues from. Nothing is kept in
// memory, so cursors survive a server restart (until the OS cleans its temp folder).
const responsesDir = () => join(exportRoot(), 'responses');
export function storeResponse(text) {
  const id = createHash('sha1').update(text).digest('hex').slice(0, 16);
  const dir = responsesDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.txt`);
  if (!existsSync(file)) writeFileSync(file, text);
  return { id, text, file };
}
function loadResponse(cursor) {
  const m = String(cursor).trim().match(/^([a-f0-9]{16}):(\d+)$/);
  if (!m) throw new Error(`Invalid cursor "${cursor}": use the cursor given at the end of a truncated response, e.g. "0123456789abcdef:100000".`);
  const file = join(responsesDir(), `${m[1]}.txt`);
  if (!existsSync(file)) throw new Error(`That response is no longer stored (${file}). Call the tool again.`);
  return { r: { id: m[1], text: readFileSync(file, 'utf8'), file }, offset: +m[2] };
}
/** The part of a stored response from `offset` that fits in `max` characters, with how to read the rest. */
export function page({ id, text, file }, offset, max) {
  const total = text.length;
  if (offset >= total) return `(End of the response: all ${total} characters were returned.)`;
  const endNote = `\n\n(End of the response: characters ${offset}–${total} of ${total}.)`;
  if (total - offset + (offset ? endNote.length : 0) <= max) return offset ? text.slice(offset) + endNote : text.slice(offset);
  const note = end => `\n\n… TRUNCATED: characters ${offset}–${end} of ${total} shown (response limit ${max}). ` +
    `To read the rest, call read_more with cursor "${id}:${end}" (repeat with the cursor each part gives until it says it's the end), ` +
    `or open the full response at ${file}. A larger maxChars returns more per call.`;
  const room = Math.max(500, max - note(total).length); // the note at its longest
  let end = Math.min(total, offset + room);
  const nl = text.lastIndexOf('\n', end);
  if (nl > offset + room / 2) end = nl + 1; // end on a whole line
  return text.slice(offset, end) + note(end);
}

export function createServer({ paths = [], cwd, maxChars } = {}) {
  const ws = new Workspace({ paths, cwd });
  /** The user's project folders: the client's workspace roots, else the working directory. */
  const projectDirs = () => (ws.roots.length ? ws.roots : [ws.cwd]);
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
  /** Keep every text part within the response budget (images are not counted): the rest is read with read_more. */
  const cap = (res, max) => {
    for (const c of res?.content || []) if (c.type === 'text' && c.text.length > max) c.text = page(storeResponse(c.text), 0, max);
    return res;
  };
  const tool = (name, description, shape, fn, { paged = false } = {}) => server.registerTool(name, { description, inputSchema: shape }, async args => {
    try { const res = await fn(args); return paged ? res : cap(res, args?.maxChars || limit); } catch (e) { return fail(e); }
  });
  const maxCharsArg = z.number().int().min(MIN_MAX_CHARS).max(5_000_000).optional().describe(`Character budget for this response (server default ${limit}). Raise it for large-context models, lower it for small ones. Full files are always written to disk.`);

  tool('read_more', 'Continue a response that was TRUNCATED: pass the cursor given at its end to get the next part (each part gives the cursor for the one after it, until the end).', {
    cursor: z.string().describe('The cursor from the end of the truncated response, e.g. "0123456789abcdef:100000".'),
    maxChars: maxCharsArg,
  }, async ({ cursor, maxChars }) => {
    const { r, offset } = loadResponse(cursor);
    return { content: [{ type: 'text', text: page(r, offset, maxChars || limit) }] };
  }, { paged: true });

  tool('list_fig_files', 'List the Figma .fig files available in the workspace (or passed on the command line).', {}, async () => {
    await refreshRoots();
    const files = ws.discover();
    return text(files.length ? files.map(f => `- ${f}  (${(statSync(f).size / 1e6).toFixed(1)} MB)`).join('\n') : `No .fig files found under ${ws.searchDirs().join(', ')}`);
  });

  tool('list_frames', 'List the pages and top-level frames (screens, component sets, frames, groups and instances placed on the canvas) in a .fig file, with ids, sizes, positions on the canvas (@x,y: what is drawn next to a frame), the number of prototype links in each and the prototype flow starting points.', {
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
      lines.push(`- ${fr.id}  ${fr.kind.padEnd(13)} "${fr.name}"  ${fr.size} @${fr.at}${fr.links ? `  ${fr.links} prototype link${fr.links === 1 ? '' : 's'}` : ''}${fr.flowStart ? `  ▶ prototype start (${fr.flowStart})` : ''}`);
    }
    return text(lines.join('\n'));
  });

  tool('get_frame', 'Start here to implement a frame/screen/component (any node). Returns the implementation-ready data: summary of fonts, components + variants, design tokens, the states of its components (hover, pressed, a menu opening, a search field: variants drawn outside the frame, each with its id to get_frame), auto-playing animations, navigation and the overlays/modals it opens, the sections (large frames: get_frame each section and build them one by one), plus an HTML+CSS reproduction. Everything the summary lists is part of the work; search the file for the rest of the screen too (the same screen at other widths or states, parts drawn next to it: list_frames gives names and positions). Writes index.html, styles.css, tokens.css, spec.json, DESIGN.md, preview.png and assets/ (SVG icons, images) to disk.', {
    file: fileArg,
    frame: frameArg,
    outDir: z.string().optional().describe('Where to write the export. Default: <OS temp>/openfig-mcp/<file>/<frame>-<id>/ (outside the workspace). Pass a project folder (e.g. "src/assets/figma") to keep the files.'),
    maxChars: maxCharsArg,
    includeHtml: z.boolean().optional().describe('Include HTML/CSS inline in the response (default true).'),
    textSizing: z.enum(['exact', 'fluid']).optional().describe('exact (default): text boxes get the size Figma measured, so the layout matches the design exactly. fluid: text that hugs its content is sized by the browser (only exact with the same fonts).'),
  }, async ({ file, frame, outDir, maxChars = limit, includeHtml = true, textSizing }) => {
    await refreshRoots();
    const f = await open(file, frame);
    const r = await f.getFrame(frame, { outDir, maxChars, textSizing, roots: ws.roots });
    const out = [r.summary];
    const large = r.meta.layout?.large || !!r.truncatedDepth;
    if (r.sections.length > 1) {
      out.push(`## Sections${large ? ' — build and verify them one by one: get_frame <id> gives each one\'s values, HTML and CSS' : ' (call get_frame on an id to drill in)'}\n${r.sections.map(s => `- ${s.id} "${s.name}" (${s.type}, ${s.nodes} nodes) ${s.box}${s.depth ? ` (inside "${s.parent}")` : ''}${s.outside ? ' — outside the frame, clipped away in Figma: not visible, nothing to build' : ''}`).join('\n')}`);
    }
    if (includeHtml) {
      out.push(`## tokens.css\n\`\`\`css\n${r.tokensCss}\`\`\``);
      if (r.truncatedDepth) {
        // a collapsed tree is a poor thing to build from: the sections, one get_frame each, are complete
        out.push(`## index.html and styles.css — not inlined: this frame is too large (${r.fullHtml.length} characters of HTML). They are in ${r.files.html || 'the export'} and ${r.files.css || 'styles.css'}. Build it section by section: get_frame on each section id above returns that section's complete HTML, CSS and values.`);
      } else {
        out.push(`## styles.css\n\`\`\`css\n${r.css}\n\`\`\``);
        out.push(`## index.html (body)\n\`\`\`html\n${r.html}\n\`\`\``);
      }
    }
    return text(out.join('\n\n'));
  });

  tool('get_outline', 'A compact outline of a frame\'s layer tree, one line per layer: id, type, name, size and position in the frame (x,y from its top-left), auto layout (direction, gap, padding), component and variant with its property values, the icons inside, image/icon exports, text (with its visible width where the box is wider), and each layer\'s prototype links (→ click: navigate to …). Use it to find your way around a large screen before calling get_frame on the part you need, and to look at frames around the one you build.', {
    file: fileArg, frame: frameArg, maxChars: maxCharsArg,
    depth: z.number().int().min(0).optional().describe('How many levels below the frame to show (default: all).'),
  }, async ({ file, frame, depth }) => {
    await refreshRoots();
    const f = await open(file, frame);
    const o = await f.outline(frame, { depth: depth ?? Infinity });
    return text(`# Outline of "${o.frame.name}" (${o.frame.id}), ${o.frame.size.width}×${o.frame.size.height}\n${o.text}`);
  });

  tool('render_frame', 'Optional: render a frame/node to a PNG for a visual overview (drawn from the file\'s own geometry and glyph outlines). Not needed for implementation: get_frame has the exact values.', {
    file: fileArg, frame: frameArg,
    maxSize: z.number().int().min(200).max(4096).optional().describe('Max width/height of the returned image in px (default 1600).'),
    outPath: z.string().optional().describe('Also save the PNG here.'),
  }, async ({ file, frame, maxSize = 1600, outPath }) => {
    const f = await open(file, frame);
    const { png, node, fontWarning: fw } = await f.render(frame, { maxDim: maxSize, roots: ws.roots });
    if (outPath) { const { dirname } = await import('path'); outPath = safePath(outPath); mkdirSync(dirname(resolve(outPath)), { recursive: true }); writeFileSync(resolve(outPath), png); }
    return {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: `Rendered "${node.name}" (${node.id}, ${Math.round(node.size.x)}×${Math.round(node.size.y)}).${fw ? ` ${fw}` : ''} Note: this is an approximate render by openfig; small differences from Figma are expected.${outPath ? ` Saved to ${resolve(outPath)}` : ''}` },
      ]
    };
  });

  tool('verify_implementation', 'Verify your implementation against the Figma design, in the page where it runs: its route in the running app, with the app\'s global styles, layout and providers (not a copy, a test page or a component rendered alone: global CSS, a UI library or a parent component can override your styles, and only the real page shows it). Opens the page (URL or .html file) in Edge/Chrome at the size of the screen, compares every element tagged data-figma-id="<Figma id>" with the position and size Figma stored and its computed style with Figma\'s (corner radius, background, border, shadow, opacity, text color/size/weight/line height/letter spacing — catches UI-library defaults overriding the design), checks the texts and fonts, compares the page pixels with the design and says where they differ, and scrolls the page to check that sticky and fixed layers stay in place. Only tagged elements are checked: tag every text, section and painted box; the report lists the untagged ones. Lists what is off, and for a style that differs the CSS rule the page\'s value comes from: fix and call it again until it matches. Verify the frame and then each state (with steps), overlay and other width or part you built.', {
    file: fileArg, frame: frameArg,
    target: z.string().describe('Where your implementation runs: a URL (e.g. "http://localhost:5173/login") or a path to an .html file.'),
    selector: z.string().optional().describe('CSS selector of the element that represents `frame` (default: [data-figma-id="<frame id>"], else the first element in <body>). Positions are measured from this element\'s top-left corner, so it must be the element that matches `frame`: to check one part of the page, pass that part\'s Figma id as `frame` too (otherwise every position is off by the part\'s offset).'),
    tolerance: z.number().min(0).optional().describe('Allowed difference in px (default 0.5).'),
    waitMs: z.number().int().min(0).optional().describe('Extra time to wait after load (animations, data), in ms.'),
    steps: z.array(z.object({
      action: z.enum(['click', 'dblclick', 'hover', 'focus', 'fill', 'press', 'check', 'uncheck', 'wait']),
      selector: z.string().optional().describe('CSS selector of the element to act on.'),
      text: z.string().optional().describe('Visible text of the element to act on (when there is no selector).'),
      nth: z.number().int().min(0).optional().describe('Which match, when several (default 0, the first).'),
      value: z.string().optional().describe('Text to type, for fill.'),
      key: z.string().optional().describe('Key for press, e.g. "Enter", "Escape", "ArrowDown".'),
      ms: z.number().int().min(0).max(30000).optional().describe('Time to wait, for wait.'),
    })).optional().describe('Actions run after load and before comparing, to bring the page to the state this frame shows: e.g. to check a "starred" or "toggle on" frame, [{ "action": "click", "selector": "[data-figma-id=\\"12:34\\"]" }]; for a hover frame, a hover step. When a frame shows that state, pass it as `frame`; for one element\'s hover / pressed / focus state, either keep the screen\'s frame (that element is then listed as differing, and its page values should be the state\'s values from the summary / get_component), or pass the state\'s variant id as `frame` and the instance\'s element as `selector` (its layers are matched by name to the instance).'),
    outDir: z.string().optional().describe('Where to write implementation.png, design.png and diff.png (default: next to the frame export in the OS temp dir).'),
    command: z.string().optional().describe('Command that serves the target URL, e.g. "npm run dev". The tool starts it (in `cwd`) if the URL doesn\'t answer, keeps it running for every later verification and stops it when the MCP server exits. Use this instead of starting the dev server in a terminal yourself.'),
    cwd: z.string().optional().describe('Folder to run `command` in (default: the workspace folder).'),
    startTimeoutMs: z.number().int().min(1000).max(600000).optional().describe('How long to wait for the URL to answer after starting `command` (default 120000).'),
  }, async ({ file, frame, target, selector, tolerance, waitMs, steps, outDir, command, cwd, startTimeoutMs }) => {
    await refreshRoots();
    const f = await open(file, frame);
    const { verifyImplementation, verifyReport } = await import('./verify.mjs');
    const { exportRoot } = await import('./api.mjs');
    let served = null;
    if (command) {
      if (!/^https?:\/\//i.test(target)) throw new Error('`command` needs `target` to be the URL it serves (http://…).');
      served = await ensureServer(target, command, cwd ? resolve(projectDirs()[0], cwd) : projectDirs()[0], { timeoutMs: startTimeoutMs });
    }
    const dir = outDir ? resolve(projectDirs()[0], safePath(outDir)) : join(exportRoot(), 'verify', String(frame).replace(/[^a-z0-9]+/gi, '-').slice(0, 60));
    const r = await verifyImplementation(f, frame, target, { selector, tolerance, waitMs, steps, outDir: dir, base: projectDirs()[0] });
    // the complete lists (the response shows the largest differences first)
    r.files.report = join(dir, 'report.md');
    writeFileSync(r.files.report, verifyReport(r, { full: true }));
    const notes = [];
    if (served?.started) notes.push(`Started "${command}" (pid ${served.pid}) for this check; it stays up for the next verifications and stops when this MCP session ends.`);
    if (served?.reused) notes.push(`Reused the "${command}" server started earlier.`);
    return text(verifyReport(r) + (notes.length ? `\n\n${notes.join(' ')}` : '') + `\n\n${FINISH_NOTE}`);
  });

  tool('get_preview_harness', 'How to verify a page that needs a login, a backend or data you don\'t have, in its real context: general instructions for a harness that renders the whole page the screen is on, the way the app renders it (global styles, layout, providers), with only the login, backend and data mocked, in any framework or language. Gives the harness contract, a free port and the verify_implementation call to make. Only for a page that can\'t be opened in the running app; finish_verification stops its server and reports the folder if it is left.', {
    file: fileArg, frame: frameArg,
    route: z.string().optional().describe('The route of the page the screen is on, in the app (e.g. "/dashboard"). Default "/".'),
    project: z.string().optional().describe('Project folder (where package.json is), default: the workspace folder.'),
  }, async ({ file, frame, route, project }) => {
    await refreshRoots();
    const f = await open(file, frame);
    const { node } = f.locate(frame);
    const root = project ? resolve(projectDirs()[0], project) : projectDirs()[0];
    return text(harnessGuide({ root, frameId: idOf(node), name: node.name, width: node.size.x, height: node.size.y, port: await freePort(), route }));
  });

  tool('finish_verification', 'LAST STEP, before you mark the implementation complete. Stops every dev/preview server the tool started for verification, checks the files you created or edited (pass the list you kept) for leftover verification attributes (data-figma-id="…", data-figma-*, figma-id, data-id with a Figma id) and comments that mention Figma ("// Figma: …", "/* from figma */", "<!-- Figma … -->"). It only reports: nothing is changed. Remove what you added yourself, delete the preview harness folder if you made one, and call it again until it reports clean.', {
    files: z.array(z.string()).describe('Every file you created or edited in this work (paths relative to the project or absolute). Keep this list as you go.'),
    dir: z.string().optional().describe('Project folder the paths are relative to (default: the workspace folder).'),
  }, async ({ files, dir }) => {
    await refreshRoots();
    const base = dir ? resolve(projectDirs()[0], dir) : projectDirs()[0];
    const servers = runningServers();
    stopAll();
    const lines = [];
    if (servers.length) lines.push(`Stopped ${servers.length} server${servers.length > 1 ? 's' : ''} started for verification: ${servers.map(s => `"${s.command}"`).join(', ')}.`);
    const harness = [...new Set([base, ...projectDirs()].map(d => join(d, HARNESS_DIR)))].filter(existsSync);
    if (harness.length) lines.push(`The preview harness is still there: ${harness.join(', ')}. Delete it (it was only for verification).`);
    lines.push(leftoversReport(findVerificationLeftovers(files, { base })));
    return text(lines.join('\n\n'));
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
    let node, sameName = [];
    try { node = f.findNode(component); } catch { node = null; }
    { const q = component.toLowerCase(); sameName = doc.nodes.filter(n => (n.isStateGroup || (n.type === 'SYMBOL' && !doc.componentSet(n))) && n.name.toLowerCase() === q); }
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
    // several components share this name: the one an instance uses is named by its id (data-component-id / spec.json component.id)
    if (sameName.length > 1) lines.push(`Note: ${sameName.length} components are named "${node.name}": ${sameName.map(n => idOf(n)).join(', ')}. This is ${idOf(node)}; for the one an instance uses, call get_component with the id get_frame lists under "Components used".`);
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
    if (outPath) { const { dirname } = await import('path'); outPath = safePath(outPath); mkdirSync(dirname(resolve(outPath)), { recursive: true }); writeFileSync(resolve(outPath), svg); }
    return text(outPath ? `Saved ${svg.length} bytes to ${resolve(outPath)}\n\n${svg.slice(0, 4000)}` : svg.length > maxChars ? svg.slice(0, maxChars - 200) + '\n<!-- truncated at the response limit: pass outPath to save the full SVG, or a larger maxChars -->' : svg);
  });

  server.registerPrompt('implement_frame', {
    description: 'Implement a Figma frame from a .fig file in this project: everything the screen needs (states, overlays, other widths, parts drawn beside it), verified part by part',
    argsSchema: { frame: z.string().describe('Frame name, id or Figma URL'), file: z.string().optional().describe('.fig file (optional)'), stack: z.string().optional().describe('e.g. "React + Tailwind"') },
  }, ({ frame, file, stack }) => ({
    messages: [{
      role: 'user', content: {
        type: 'text', text:
          `Implement the Figma frame "${frame}"${file ? ` from ${file}` : ''}${stack ? ` using ${stack}` : ' using this project\'s framework and conventions'}: the whole screen as the design defines it, not only the layers inside the frame.\n` +
          `1. Call get_frame for it. Everything its summary lists is part of the work: the states of its components (variants drawn outside the frame: hover, menus, search fields, each with its id) and the overlays and screens it opens. Then search the file for the rest of the screen: the same screen at other widths or in other states (list_frames with a word of its name as query) and parts drawn next to it on the canvas (list_frames gives every frame\'s position). Build what belongs to the screen, or tell me which parts you left out and why.\n2. Build from its data — the summary and spec.json hold the exact values from the file (boxes, auto-layout, padding, gap, colors, typography, text, component props). Use the HTML reproduction only as a reference; it approximates a few effects CSS can't express. A large frame: build it section by section (get_frame each section id).\n3. Reuse the exported assets (SVG icons, images, fonts) from the export folder. If the project has a theme (Tailwind theme, CSS variables, a theme object, token files), map each token in tokens.css to the theme key with the same value and use that key; add a key only for a value the theme lacks, and tell me which ones you added.\n4. Build reusable components for repeated Figma components (see "Components used") with every state the summary lists: hover/pressed/focus in CSS with their transitions, click states and overlays in JavaScript, animations, sticky parts; wire every link and navigation.\n5. Use flexbox/grid layouts where the design uses auto-layout; keep exact spacing, sizes, colors and typography.\n6. If you use a UI library's components (MUI, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…), check each one's defaults against the Figma values (radius, padding, height, gap, background, border, shadow, typography, icon size) and override every default that differs, in the project's own code (theme overrides, style props/classes or a local wrapper), never in node_modules or the library's files. Note each override.\n7. Put data-figma-id="<Figma id>" on every element you build: every text, section and painted box and each component instance (pass the id as a prop in reused components). For library components, put it on the element that paints the component (e.g. the dialog's paper, not its outer wrapper). These tags are temporary: add nothing else for debugging. Don't mention Figma in comments (no "// Figma: …", "# figma", "<!-- Figma … -->"), class names or variable names.\n8. Call verify_implementation with this frame on the page where your code runs, rendered by the app itself with its global styles, layout and providers (not a copy, a test page or the component rendered alone: global CSS, a UI library or a parent component can override your styles, and only the real page shows it): the .html file, or the dev server URL of the page\'s route plus command (e.g. "npm run dev") so the tool starts, reuses and stops the server itself — don\'t start servers in background terminals. If the page needs a login or a backend, call get_preview_harness: it says how to render that whole page with only the login, backend and data mocked. Fix everything it lists (geometry, styles and the rule behind each differing value, untagged layers, where the pixels differ) from the exact data and verify again until it reports a match. Then verify every state and overlay and every other width or part you built (frame = its id, steps that reach it).\n   ${FINAL_CHECK}\n9. Before you mark the work complete: keep a list of every file you create or edit as you go; after the final verification remove the data-figma-id attributes and any Figma comments you added, delete the .openfig-harness folder if you made one, and stop any process you started yourself. Then call finish_verification with that list — it stops the servers started for verification, reports anything left in those files without changing anything. Remove what you added (keep what was there before) and call it again until it reports clean.\n10. When you finish, tell me what you built (the frame, its states and overlays, the other widths and parts you found) and what you left out (and why), which UI library defaults you overrode (component, property, library default → Figma value, file changed) and, if the summary lists missing fonts, which fonts to add and where (keep the fallback meanwhile).`
      }
    }]
  }));

  return server;
}
