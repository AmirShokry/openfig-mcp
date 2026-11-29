// Fonts. openfig-mcp never downloads fonts. It reports exactly which font files a design needs
// (family + style, as Figma names them), finds them locally, and uses them in the export
// (@font-face + copied files) so the HTML renders in the real typeface. When a font is missing, the
// export falls back to system fonts and the response tells the agent to mention it to the user.
//
// Search order: a `fonts/` folder next to the .fig, `fonts/` in the workspace folders,
// OPENFIG_MCP_FONT_DIRS, then the fonts installed on the machine.
import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from 'fs';
import { join, dirname, basename, resolve } from 'path';
import { homedir } from 'os';

const FONT_FILE = /\.(ttf|otf|ttc|woff|woff2)$/i;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function systemDirs() {
  return [
    process.env.WINDIR && join(process.env.WINDIR, 'Fonts'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'),
    '/Library/Fonts', '/System/Library/Fonts', join(homedir(), 'Library', 'Fonts'),
    '/usr/share/fonts', '/usr/local/share/fonts', join(homedir(), '.fonts'), join(homedir(), '.local', 'share', 'fonts'),
  ].filter(Boolean);
}
const envDirs = () => (process.env.OPENFIG_MCP_FONT_DIRS || '').split(/[;,]/).map(s => s.trim()).filter(Boolean);

/** Folders searched for a .fig file, project folders first. */
export function fontDirs(figPath, roots = []) {
  const project = [figPath && join(dirname(resolve(figPath)), 'fonts'), ...roots.map(r => join(r, 'fonts'))].filter(Boolean);
  return { project: [...new Set(project)], env: envDirs(), system: systemDirs() };
}

function listFiles(dir, depth = 0, out = []) {
  let entries; try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    if (FONT_FILE.test(e)) out.push(p);
    else if (depth < 4 && !/\.[a-z0-9]{2,5}$/i.test(e)) { try { if (statSync(p).isDirectory()) listFiles(p, depth + 1, out); } catch {} }
  }
  return out;
}

// ---------------------------------------------------------------- reading font files
function nameString(buf, platform) {
  if (platform === 0 || platform === 3) { let o = ''; for (let i = 0; i + 1 < buf.length; i += 2) o += String.fromCharCode(buf.readUInt16BE(i)); return o; }
  return buf.toString('latin1');
}

/** Faces in an sfnt file (TTF/OTF/TTC), reading only the table directory and name / OS/2 / fvar. */
function parseSfnt(path) {
  const fd = openSync(path, 'r');
  const read = (off, len) => { const b = Buffer.alloc(len); const n = readSync(fd, b, 0, len, off); return b.subarray(0, n); };
  try {
    const head = read(0, 12);
    const isTtc = head.toString('latin1', 0, 4) === 'ttcf';
    let offsets = [0];
    if (isTtc) { const n = head.readUInt32BE(8); const t = read(12, 4 * n); offsets = Array.from({ length: n }, (_, i) => t.readUInt32BE(4 * i)); }
    const faces = [];
    for (const base of offsets) {
      const numTables = read(base + 4, 2).readUInt16BE(0);
      const dir = read(base + 12, 16 * numTables);
      const tables = {};
      for (let i = 0; i + 16 <= dir.length; i += 16) tables[dir.toString('latin1', i, i + 4)] = { off: dir.readUInt32BE(i + 8), len: dir.readUInt32BE(i + 12) };
      const f = { names: {}, weight: 400, italic: false };
      if (tables.name) {
        const nt = read(tables.name.off, Math.min(tables.name.len, 1 << 20));
        const count = nt.readUInt16BE(2), strOff = nt.readUInt16BE(4);
        for (let i = 0; i < count && 6 + 12 * i + 12 <= nt.length; i++) {
          const r = 6 + 12 * i;
          const platform = nt.readUInt16BE(r), lang = nt.readUInt16BE(r + 4), id = nt.readUInt16BE(r + 6), len = nt.readUInt16BE(r + 8), off = nt.readUInt16BE(r + 10);
          if (![1, 2, 4, 6, 16, 17].includes(id) || strOff + off + len > nt.length) continue;
          const english = platform === 3 ? lang === 0x409 : platform === 1 ? lang === 0 : true;
          if (f.names[id] && !english) continue;
          f.names[id] = nameString(nt.subarray(strOff + off, strOff + off + len), platform);
        }
      }
      if (tables['OS/2']) { const o = read(tables['OS/2'].off, 64); if (o.length >= 64) { f.weight = o.readUInt16BE(4) || 400; f.italic = !!(o.readUInt16BE(62) & 1); } }
      if (tables.fvar) {
        const fv = read(tables.fvar.off, Math.min(tables.fvar.len, 4096));
        const axesOff = fv.readUInt16BE(4), axisCount = fv.readUInt16BE(8), axisSize = fv.readUInt16BE(10);
        for (let i = 0; i < axisCount; i++) {
          const a = axesOff + i * axisSize;
          if (a + 20 > fv.length) break;
          const tag = fv.toString('latin1', a, a + 4);
          if (tag === 'wght') f.weightRange = [fv.readInt32BE(a + 4) / 65536, fv.readInt32BE(a + 12) / 65536];
          if (tag === 'ital' || tag === 'slnt') f.hasItalicAxis = true;
          if (tag === 'opsz') f.hasOpsz = true;
        }
      }
      if (/italic|oblique/i.test(f.names[17] || f.names[2] || '')) f.italic = true;
      faces.push({ family: f.names[16] || f.names[1] || '', style: f.names[17] || f.names[2] || '', full: f.names[4] || '', postscript: f.names[6] || '', weight: f.weight, italic: f.italic, weightRange: f.weightRange, variable: !!f.weightRange, hasItalicAxis: f.hasItalicAxis, hasOpsz: !!f.hasOpsz });
    }
    return faces;
  } finally { closeSync(fd); }
}

const metaCache = new Map(); // path -> { mtime, faces }
/** Faces of a font file (cached). WOFF/WOFF2 are matched by file name only. */
function facesOf(path) {
  let st; try { st = statSync(path); } catch { return []; }
  const hit = metaCache.get(path);
  if (hit && hit.mtime === st.mtimeMs) return hit.faces;
  let faces = [];
  try {
    if (/\.(ttf|otf|ttc)$/i.test(path)) faces = parseSfnt(path);
    else {
      const name = basename(path).replace(FONT_FILE, '');
      const [fam, sty = 'Regular'] = name.split(/[-_ ](?=[A-Za-z]+$)/);
      faces = [{ family: fam, style: sty, full: name, postscript: name, weight: weightOf(sty), italic: /italic|oblique/i.test(sty), fromFileName: true }];
    }
  } catch { faces = []; }
  metaCache.set(path, { mtime: st.mtimeMs, faces });
  return faces;
}

// ---------------------------------------------------------------- matching
const WEIGHTS = [[/thin|hairline/, 100], [/extra ?light|ultra ?light/, 200], [/light/, 300], [/semi ?bold|demi ?bold/, 600], [/extra ?bold|ultra ?bold/, 800], [/black|heavy/, 900], [/bold/, 700], [/medium/, 500]];
export function weightOf(style) { const s = String(style || '').toLowerCase(); for (const [re, w] of WEIGHTS) if (re.test(s)) return w; return 400; }

/** Score how well a face matches a Figma font ({ family, style, postscript }); 0 = no match. */
function score(face, want) {
  if (want.postscript && face.postscript && norm(face.postscript) === norm(want.postscript)) return 100;
  const fam = norm(want.family);
  const famOk = norm(face.family) === fam || (face.fromFileName && norm(face.family).startsWith(fam));
  if (!famOk) return 0;
  const w = weightOf(want.style), it = /italic|oblique/i.test(want.style || '');
  if (face.variable) {
    const [lo, hi] = face.weightRange;
    if (w < lo || w > hi) return 0;
    return face.italic === it ? 80 : (it && face.hasItalicAxis ? 60 : 0);
  }
  if (face.italic !== it) return 0;
  if (norm(face.style) === norm(want.style)) return 90;
  return face.weight === w ? 70 : 0;
}

let systemIndex = null;
function filesIn(dirs) { return dirs.flatMap(d => listFiles(d)); }

/**
 * Find the file for each font a design uses.
 * @param fonts  [{ family, style, postscript }]
 * @returns [{ family, style, weight, italic, postscript, file, source: 'project'|'env'|'system'|null }]
 */
export function locateFonts(fonts, { figPath, roots = [] } = {}) {
  const dirs = fontDirs(figPath, roots);
  const groups = [['project', filesIn(dirs.project)], ['env', filesIn(dirs.env)], ['system', systemIndex ||= filesIn(dirs.system)]];
  const out = [], seen = new Set();
  for (const f of fonts) {
    if (!f.family) continue;
    const key = `${f.family}|${f.style}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let best = null;
    for (const [source, files] of groups) {
      for (const file of files) for (const face of facesOf(file)) {
        const s = score(face, f);
        if (s && (!best || s > best.s)) best = { s, file, source, face };
      }
      if (best) break; // project fonts win over installed ones
    }
    out.push({ family: f.family, style: f.style || 'Regular', weight: weightOf(f.style), italic: /italic|oblique/i.test(f.style || ''), postscript: f.postscript || undefined,
      file: best?.file || null, source: best?.source || null, variable: best?.face.variable || undefined, weightRange: best?.face.weightRange, opsz: best?.face.hasOpsz || undefined });
  }
  return out;
}

/** Required fonts grouped by family: [{ family, weights, styles, installed, missing: [style…], files: […] }]. */
export function fontReport(fonts, opts = {}) {
  const located = locateFonts(fonts, opts);
  const out = new Map();
  for (const l of located) {
    if (!out.has(l.family)) out.set(l.family, { family: l.family, weights: [], styles: [], installed: true, missing: [], files: [] });
    const r = out.get(l.family);
    if (!r.weights.includes(l.weight)) r.weights.push(l.weight);
    if (!r.styles.includes(l.style)) r.styles.push(l.style);
    if (!l.file) { r.installed = false; r.missing.push(l.style); }
    else if (!r.files.includes(l.file)) r.files.push(l.file);
  }
  for (const r of out.values()) r.weights.sort((a, b) => a - b);
  return [...out.values()];
}

/** @font-face CSS for located fonts, with files copied to `assets/fonts/` (returns { css, copies }). */
export function fontFaceCss(located) {
  const copies = new Map(); // source path -> file name in assets/fonts
  const rules = [];
  const FORMAT = { ttf: 'truetype', otf: 'opentype', woff: 'woff', woff2: 'woff2', ttc: 'collection' };
  const seen = new Set();
  for (const l of located) {
    if (!l.file || /\.ttc$/i.test(l.file)) continue; // collections can't be used in @font-face
    let name = copies.get(l.file);
    if (!name) {
      name = basename(l.file);
      let i = 2; while ([...copies.values()].includes(name)) name = basename(l.file).replace(/(\.[a-z0-9]+)$/i, `-${i++}$1`);
      copies.set(l.file, name);
    }
    const weight = l.variable && l.weightRange ? `${l.weightRange[0]} ${l.weightRange[1]}` : String(l.weight);
    const style = l.italic ? 'italic' : 'normal';
    const key = `${l.family}|${weight}|${style}|${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ext = name.split('.').pop().toLowerCase();
    rules.push(`/* ${l.family} ${l.style} (${l.source === 'system' ? 'installed on this machine' : 'project fonts'}) */\n@font-face { font-family: '${l.family.replace(/'/g, "\\'")}'; src: url('assets/fonts/${encodeURI(name)}') format('${FORMAT[ext] || ext}'); font-weight: ${weight}; font-style: ${style}; font-display: block; }`);
  }
  // Figma lays text out at a variable font's standard optical size; browsers switch to the display
  // style automatically at large sizes (narrower letters): turn that off for fonts with an opsz axis
  const opsz = [...new Set(located.filter(l => l.opsz && l.file).map(l => l.family))];
  if (opsz.length) rules.push(`/* ${opsz.join(', ')}: optical size as in Figma */\n[data-id] { font-optical-sizing: none; }`);
  return { css: rules.join('\n') + (rules.length ? '\n' : ''), copies };
}

/** Font buffers for the (rare) text drawn without glyph outlines: the design's fonts if found. */
export function previewFonts(fonts, opts = {}) {
  const buffers = [], seen = new Set();
  for (const l of locateFonts(fonts, opts)) if (l.file && !seen.has(l.file) && !/\.woff2?$/i.test(l.file)) { seen.add(l.file); try { buffers.push(readFileSync(l.file)); } catch {} }
  return { buffers, fallback: fallbackFamily() };
}

let fallback;
/** A common UI font installed on the machine (last resort for text without glyph outlines). */
export function fallbackFamily() {
  if (fallback !== undefined) return fallback;
  const files = systemIndex ||= filesIn(systemDirs());
  for (const fam of ['Segoe UI', 'Arial', 'Helvetica', 'Roboto', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans']) {
    if (files.some(p => norm(basename(p)).startsWith(norm(fam)) || norm(basename(p)) === 'segoeui')) return (fallback = fam);
  }
  return (fallback = null);
}

// Families available on Google Fonts (src/google-fonts.json, from fonts.google.com/metadata/fonts):
// only those get a Google Fonts link; commercial fonts (Helvetica Neue, …) are not there.
let googleFamilies = null;
export function onGoogleFonts(family) {
  if (!googleFamilies) {
    try { googleFamilies = new Set(JSON.parse(readFileSync(new URL('./google-fonts.json', import.meta.url), 'utf8')).map(norm)); }
    catch { googleFamilies = new Set(); }
  }
  return googleFamilies.has(norm(family));
}

/** Generic CSS family to fall back to when a design font is missing (serif fonts fall back to serif…). */
export function genericFamily(family) {
  const f = String(family || '').toLowerCase();
  if (/mono|code|courier|consol/.test(f)) return 'monospace';
  if (/serif/.test(f) && !/sans/.test(f) || /crimson|garamond|georgia|times|playfair|merriweather|lora|baskerville|caslon|bodoni|didot/.test(f)) return 'serif';
  return 'sans-serif';
}

/**
 * Note for the agent. Missing fonts never block the work: the export falls back to installed/system
 * fonts, and the agent is asked to tell the user at the end which fonts to add and where.
 * @param report  fontReport() result
 */
export function fontWarning(report, { figPath, roots = [] } = {}) {
  if (!report.length) return null;
  const missing = report.filter(r => !r.installed);
  const list = report.map(r => `${r.family} (${r.styles.join(', ')})`).join(', ');
  if (!missing.length) return `Fonts used: ${list}. All found locally and included in the export (assets/fonts + fonts.css), so the HTML renders in the real typefaces.`;
  const where = fontDirs(figPath, roots).project[0] || 'a fonts/ folder next to the .fig file';
  return [
    `Missing fonts (continue with the work: the export falls back to system fonts, and layout is unaffected because text boxes use Figma's measured sizes). When you finish, tell the user these fonts are missing, so the text looks exactly like the design once they add them:`,
    ...missing.map(r => `  - ${r.family}: ${r.missing.join(', ')} (falls back to ${genericFamily(r.family)}; ${onGoogleFonts(r.family) ? `free on Google Fonts: https://fonts.google.com/specimen/${encodeURIComponent(r.family).replace(/%20/g, '+')}` : 'not on Google Fonts: get it from its foundry or the designer\'s licensed files'})`),
    `Where: put the .ttf/.otf/.woff2 files in ${where} (or install them on the machine); the next export includes them automatically.`,
  ].join('\n');
}
