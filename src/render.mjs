// Rendering nodes to SVG / PNG: openfig's SVG builder (vendored, see src/vendor) + resvg-wasm.
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { idOf } from './util.mjs';
import { frameToSvg } from './vendor/svg-builder.mjs';
import { previewFonts, fallbackFamily } from './fonts.mjs';

const require = createRequire(import.meta.url);

let wasmReady = null;
function ensureWasm() {
  if (!wasmReady) {
    const dir = dirname(require.resolve('@resvg/resvg-wasm'));
    wasmReady = initWasm(readFileSync(join(dir, 'index_bg.wasm'))).catch(e => { if (!/already/i.test(e.message)) throw e; });
  }
  return wasmReady;
}

let baseFonts = null;
/** Fallback font for previews: a common UI font already installed on the system. */
async function base() {
  if (!baseFonts) baseFonts = previewFonts([]).buffers; // system fallback font (no downloads)
  return baseFonts;
}

/**
 * Render any node (frame, instance, vector, …) to a standalone SVG string.
 * Instances are materialized first (overrides, component props, hidden layers resolved).
 * @param {object} [opts.raw]  the raw node when `node` is an override-applied copy
 * @param {object} [opts.ctx]  override context of the node (when it lives inside an instance)
 */
// openfig draws a dashed magenta debug box for nodes it can't paint (e.g. a STAR without fills);
// those boxes are not part of the design (and can crash resvg), so strip them.
const PLACEHOLDER = /<g transform="[^"]*"><rect [^>]*stroke="#ff00ff"[^>]*\/><!-- [A-Z_?]* --><\/g>/g;
export async function nodeToSvg(doc, node, opts = {}) { return (await nodeToSvgRaw(doc, node, opts)).replace(PLACEHOLDER, ''); }

async function nodeToSvgRaw(doc, node, { raw, ctx, conv } = {}) {
  const { Converter } = await import('./convert.mjs');
  const c = conv || new Converter(doc);
  const { root, cleanup } = c.materialize(raw || node, ctx);
  try {
    const hasKids = doc.deck.getChildren(idOf(root)).length > 0;
    if (['FRAME', 'SYMBOL', 'SECTION'].includes(root.type) && hasKids) {
      return frameToSvg(doc.deck, { ...root, transform: undefined });
    }
    // frameToSvg renders a node's *children*, so wrap leaf nodes in a synthetic frame.
    const wid = { sessionID: 999999991, localID: ++Converter.seq };
    const key = `${wid.sessionID}:${wid.localID}`;
    const wrapper = { guid: wid, type: 'FRAME', name: '__wrapper', size: root.size, fillPaints: [], frameMaskDisabled: true };
    doc.deck.childrenMap.set(key, [{ ...root, transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }, parentIndex: { guid: wid, position: '!' } }]);
    try {
      return frameToSvg(doc.deck, wrapper).replace(/<rect x="0" y="0" width="[\d.]+" height="[\d.]+" fill="white"\/>/, '');
    } finally { doc.deck.childrenMap.delete(key); }
  } finally { cleanup(); }
}

/** SVG string -> PNG bytes. */
export async function svgToPng(svg, { scale = 1, maxDim, fonts = [], background } = {}) {
  await ensureWasm();
  fonts = [...(await base()), ...fonts];
  const m = svg.match(/<svg[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"/);
  const w = m ? +m[1] : 1000, h = m ? +m[2] : 1000;
  let s = scale;
  if (maxDim && Math.max(w, h) * s > maxDim) s = maxDim / Math.max(w, h);
  const attempts = [svg, svg.replace(/ filter="url\([^)]*\)"/g, ''), svg.replace(/ filter="url\([^)]*\)"/g, '').replace(/ mask="url\([^)]*\)"/g, '')];
  let lastErr;
  for (const attempt of attempts) {
    try { return render(attempt, s, fonts, background); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function render(svg, s, fonts, background) {
  const resvg = new Resvg(svg, {
    background,
    fitTo: s !== 1 ? { mode: 'zoom', value: s } : { mode: 'original' },
    font: { fontBuffers: fonts.map(b => new Uint8Array(b)), loadSystemFonts: false, defaultFontFamily: fallbackFamily() || 'Arial', sansSerifFamily: fallbackFamily() || 'Arial' },
  });
  const img = resvg.render();
  const png = img.asPng();
  img.free(); resvg.free();
  return Buffer.from(png);
}
