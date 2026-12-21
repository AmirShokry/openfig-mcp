// SVG -> PNG with resvg-wasm, in a worker thread (see svgToPng in render.mjs): ending the worker frees the
// WebAssembly memory a render grew, which a WebAssembly instance never gives back while it lives.
import { parentPort } from 'worker_threads';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

const require = createRequire(import.meta.url);
const ready = initWasm(readFileSync(join(dirname(require.resolve('@resvg/resvg-wasm')), 'index_bg.wasm')));

function render(svg, s, fonts, background, family) {
  const resvg = new Resvg(svg, {
    background,
    fitTo: s !== 1 ? { mode: 'zoom', value: s } : { mode: 'original' },
    font: { fontBuffers: fonts, loadSystemFonts: false, defaultFontFamily: family, sansSerifFamily: family },
  });
  try {
    const img = resvg.render();
    try { return img.asPng(); } finally { img.free(); }
  } finally { resvg.free(); }
}

const fontBytes = new Map(); // id -> bytes, each sent once (see svgToPng)

parentPort.on('message', async ({ id, svg, s, fonts: ids, add, background, family }) => {
  for (const [fid, bytes] of add) fontBytes.set(fid, bytes);
  const fonts = [...new Set(ids)].map(fid => fontBytes.get(fid)).filter(Boolean);
  try {
    await ready;
    // filters, then masks, are what resvg most often fails on: drawn without them rather than not at all
    const text = () => new TextDecoder().decode(svg);
    const attempts = [() => svg, () => text().replace(/ filter="url\([^)]*\)"/g, ''), () => text().replace(/ filter="url\([^)]*\)"/g, '').replace(/ mask="url\([^)]*\)"/g, '')];
    let lastErr;
    for (const attempt of attempts) {
      let png;
      try { png = render(attempt(), s, fonts, background, family); } catch (e) { lastErr = e; continue; }
      parentPort.postMessage({ id, png }, [png.buffer]);
      return;
    }
    throw lastErr;
  } catch (e) {
    parentPort.postMessage({ id, error: e?.message || String(e) });
  }
});
