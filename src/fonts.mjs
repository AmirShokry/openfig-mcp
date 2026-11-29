// Fonts: openfig-mcp never downloads or bundles fonts. It reports which fonts a design needs (the
// developer provides them) and, for preview renders only, uses fonts already installed on the machine.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

let systemFiles = null;
function listSystemFonts() {
  if (systemFiles) return systemFiles;
  const dirs = [
    process.env.WINDIR && join(process.env.WINDIR, 'Fonts'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'),
    '/Library/Fonts', '/System/Library/Fonts', join(homedir(), 'Library', 'Fonts'),
    '/usr/share/fonts', '/usr/local/share/fonts', join(homedir(), '.fonts'), join(homedir(), '.local', 'share', 'fonts'),
    ...(process.env.OPENFIG_MCP_FONT_DIRS || '').split(/[;,]/).filter(Boolean),
  ].filter(Boolean);
  systemFiles = [];
  const walk = (d, depth) => {
    let entries; try { entries = readdirSync(d); } catch { return; }
    for (const e of entries) {
      const p = join(d, e);
      if (/\.(ttf|otf|ttc)$/i.test(e)) systemFiles.push(p);
      else if (depth < 3 && !/\.[a-z0-9]{2,4}$/i.test(e)) { try { if (statSync(p).isDirectory()) walk(p, depth + 1); } catch {} }
    }
  };
  for (const d of dirs) walk(d, 0);
  return systemFiles;
}
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const installedFiles = family => listSystemFonts().filter(p => norm(p.split(/[\\/]/).pop()).startsWith(norm(family)));

// Common system UI fonts used as the preview fallback when a design font isn't installed.
const FALLBACKS = ['Inter', 'Segoe UI', 'SegoeUI', 'Arial', 'Helvetica', 'Roboto', 'DejaVuSans', 'Liberation Sans', 'NotoSans'];
let fallback = null;
function fallbackFonts() {
  if (fallback) return fallback;
  for (const fam of FALLBACKS) {
    const files = installedFiles(fam);
    if (files.length) { fallback = { family: fam, files }; return fallback; }
  }
  fallback = { family: null, files: [] };
  return fallback;
}
export function fallbackFamily() { return fallbackFonts().family; }

/** Required fonts of a design: family → weights/styles, plus whether each is installed locally. */
export function fontReport(fonts) {
  const out = new Map();
  for (const f of fonts) {
    if (!f.family) continue;
    if (!out.has(f.family)) out.set(f.family, { family: f.family, weights: [], styles: [], installed: installedFiles(f.family).length > 0 });
    const r = out.get(f.family);
    if (!r.weights.includes(f.weight)) r.weights.push(f.weight);
    if (f.style && !r.styles.includes(f.style)) r.styles.push(f.style);
  }
  for (const r of out.values()) r.weights.sort((a, b) => a - b);
  return [...out.values()];
}

/** Font buffers for a preview render: installed design fonts + a system fallback. No downloads. */
export function previewFonts(fonts) {
  const buffers = [], seen = new Set();
  const add = p => { if (seen.has(p)) return; seen.add(p); try { buffers.push(readFileSync(p)); } catch {} };
  for (const r of fontReport(fonts)) for (const p of installedFiles(r.family)) add(p);
  for (const p of fallbackFonts().files) add(p);
  return { buffers, fallback: fallbackFonts().family };
}

/** One-line warning for the developer, or null when every font is installed. */
export function fontWarning(report) {
  if (!report.length) return null;
  const list = report.map(r => `${r.family} (${r.weights.join(', ')})`).join(', ');
  const missing = report.filter(r => !r.installed).map(r => r.family);
  return `Fonts required by this design (not bundled — add them to your project, e.g. @font-face or a font service): ${list}.` +
    (missing.length ? ` Not installed on this machine: ${missing.join(', ')} — previews use a fallback font.` : '');
}
