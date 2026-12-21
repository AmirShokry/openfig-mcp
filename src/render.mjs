// Rendering nodes to SVG (src/svg.mjs) and SVG to PNG (resvg-wasm).
import { Worker } from 'worker_threads';
import { SvgRenderer } from './svg.mjs';
import { previewFonts, fallbackFamily } from './fonts.mjs';

let baseFonts = null;
/** Fallback font for previews: a common UI font already installed on the system. */
function base() {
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

// resvg runs in WebAssembly, whose memory only grows: one 1920x8000 render keeps ~350 MB for as long as the
// instance lives. Renders run in a worker that ends once no render has come for a moment, giving it back.
const IDLE_MS = 1500;
let current = null; // { worker, pending: Map(id -> { resolve, reject }), timer, sent: fonts it has }
let seq = 0;
// fonts by identity: each is sent to a worker once (a frame's fonts are the same buffers call after call)
const fontIds = new WeakMap();
let fontSeq = 0;

function renderer() {
  if (current) { clearTimeout(current.timer); return current; }
  const worker = new Worker(new URL('./render-worker.mjs', import.meta.url));
  const r = current = { worker, pending: new Map(), timer: null, sent: new Set() };
  const idle = () => {
    if (r.pending.size || current !== r) return;
    worker.unref(); // an idle renderer doesn't keep the process alive
    r.timer = setTimeout(() => { if (current === r && !r.pending.size) { current = null; worker.terminate(); } }, IDLE_MS);
    r.timer.unref();
  };
  worker.on('message', ({ id, png, error }) => {
    const p = r.pending.get(id);
    if (!p) return;
    r.pending.delete(id);
    if (error) p.reject(new Error(error)); else p.resolve(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
    idle();
  });
  const fail = e => {
    if (current === r) { current = null; clearTimeout(r.timer); }
    for (const p of r.pending.values()) p.reject(e);
    r.pending.clear();
  };
  worker.on('error', fail);
  worker.on('exit', code => fail(new Error(`The PNG renderer stopped (exit code ${code})`)));
  return r;
}

/** SVG string -> PNG bytes. */
export async function svgToPng(svg, { scale = 1, maxDim, fonts = [], background } = {}) {
  const m = svg.match(/<svg[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"/);
  const w = m ? +m[1] : 1000, h = m ? +m[2] : 1000;
  let s = scale;
  if (maxDim && Math.max(w, h) * s > maxDim) s = maxDim / Math.max(w, h);
  const family = fallbackFamily() || 'Arial';
  const r = renderer();
  const ids = [], add = [];
  for (const b of [...base(), ...fonts]) {
    let fid = fontIds.get(b);
    if (!fid) fontIds.set(b, (fid = ++fontSeq));
    ids.push(fid);
    if (!r.sent.has(fid)) { r.sent.add(fid); add.push([fid, new Uint8Array(b.buffer, b.byteOffset, b.byteLength)]); }
  }
  // the SVG goes as bytes the worker takes over (not copied): one of a large frame, images inlined, is tens of MB
  const bytes = new TextEncoder().encode(svg);
  r.worker.ref();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    r.pending.set(id, { resolve, reject });
    r.worker.postMessage({ id, svg: bytes, s, fonts: ids, add, background, family }, [bytes.buffer]);
  });
}
