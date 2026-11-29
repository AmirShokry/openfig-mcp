// Rendering nodes to SVG (src/svg.mjs) and SVG to PNG (resvg-wasm).
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { SvgRenderer } from './svg.mjs';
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
 * Render any node (frame, instance, vector, text, …) to a standalone SVG string.
 * Drawn from Figma's stored geometry: glyph outlines for text (no fonts needed), precomputed
 * shape/stroke outlines, the override-resolved instance tree, clipping and masks.
 * @param {object} [opts.raw]  the raw node when `node` is an override-applied copy
 * @param {object} [opts.ctx]  override context of the node (when it lives inside an instance)
 */
export async function nodeToSvg(doc, node, opts = {}) { return (await renderSvg(doc, node, opts)).svg; }

/** Like nodeToSvg, plus render statistics ({ glyphs, textFallback, images, missingImages, … }). */
export async function renderSvg(doc, node, { raw, ctx, conv, background, bake } = {}) {
  const { Converter } = await import('./convert.mjs');
  const c = conv || new Converter(doc);
  return new SvgRenderer(doc, c).render(raw || node, ctx, { background, bake });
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
