// Verify an implementation against the Figma design: geometry of every tagged element and a pixel
// comparison with the render from Figma's own geometry. Uses an installed Edge/Chrome (CHROME_PATH).
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { Converter } from './convert.mjs';
import { gid } from './util.mjs';
import { nodeToSvg, svgToPng } from './render.mjs';

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
];
export const findBrowser = () => process.env.CHROME_PATH || BROWSERS.find(existsSync) || null;

/** Figma's box (x, y, w, h relative to the frame) for every layer, keyed by Figma id (incl. instance paths). */
function figmaBoxes(doc, node, ctx) {
  const conv = new Converter(doc);
  const { root, cleanup } = conv.materialize(node, ctx);
  const boxes = new Map();
  try {
    const walk = (n, ox, oy, rotated) => {
      const t = n.transform || {};
      const isRoot = n === root;
      const x = isRoot ? 0 : ox + (t.m02 || 0), y = isRoot ? 0 : oy + (t.m12 || 0);
      const rot = rotated || (!isRoot && (Math.abs(t.m01 || 0) > 1e-3 || Math.abs(t.m10 || 0) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0));
      boxes.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name, rotated: rot, text: n.type === 'TEXT' ? n.textData?.characters : undefined });
      for (const c of doc.deck.getChildren(gid(n.guid))) walk(c, x, y, rot);
    };
    walk(root, 0, 0, false);
  } finally { cleanup(); }
  return boxes;
}

/**
 * @param fig     FigFile
 * @param ref     frame reference (id, URL, name)
 * @param target  URL (http://localhost:3000/login) or path to an .html file
 * @param opts.selector   CSS selector of the element that represents the frame (default: [data-figma-id=<frame id>], else body's first element)
 * @param opts.tolerance  px (default 0.5)
 * @param opts.outDir     where to write screenshots and the diff image
 */
export async function verifyImplementation(fig, ref, target, { selector, tolerance = 0.5, outDir, waitMs = 0 } = {}) {
  const { chromium } = await import('playwright-core');
  const { PNG } = await import('pngjs');
  const ssimMod = await import('ssim.js');
  const ssim = ssimMod.ssim || ssimMod.default?.ssim || ssimMod.default;
  const { node, ctx } = fig.locate(ref);
  const frameId = ctx?.idPrefix ? null : `${node.guid.sessionID}:${node.guid.localID}`;
  const exe = findBrowser();
  if (!exe) throw new Error('No Edge/Chrome found for verification. Install one or set CHROME_PATH to its executable.');
  const url = /^[a-z]+:\/\//i.test(target) ? target : pathToFileURL(resolve(target)).href;
  const W = Math.ceil(node.size.x), H = Math.ceil(node.size.y);
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: Math.max(W, 320), height: Math.max(H, 240) }, deviceScaleFactor: 1 });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.evaluate(() => document.fonts?.ready);
    if (waitMs) await page.waitForTimeout(waitMs);
    const sel = selector || (frameId && await page.$(`[data-figma-id="${frameId}"]`) ? `[data-figma-id="${frameId}"]` : (frameId && await page.$(`[data-id="${frameId}"]`) ? `[data-id="${frameId}"]` : 'body > *'));
    const rootEl = await page.$(sel);
    if (!rootEl) throw new Error(`No element matches "${sel}" on ${url}`);
    const dom = await page.evaluate(s => {
      const root = document.querySelector(s); const rb = root.getBoundingClientRect();
      const els = [...root.querySelectorAll('[data-figma-id], [data-id]')].map(e => { const b = e.getBoundingClientRect(); return { id: e.getAttribute('data-figma-id') || e.getAttribute('data-id'), x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, transformed: getComputedStyle(e).transform !== 'none' }; });
      return { els, text: root.innerText, w: rb.width, h: rb.height };
    }, sel);
    const shot = await rootEl.screenshot();
    // geometry
    const expected = figmaBoxes(fig.doc, node, ctx);
    const deviations = [], seen = new Set();
    let matched = 0, within = 0;
    for (const e of dom.els) {
      const b = expected.get(e.id);
      if (!b || b.rotated || e.transformed) continue;
      seen.add(e.id); matched++;
      const err = Math.max(Math.abs(e.x - b.x), Math.abs(e.y - b.y), Math.abs(e.w - b.w), Math.abs(e.h - b.h));
      if (err <= tolerance) within++;
      else deviations.push({ id: e.id, name: b.name, type: b.type, err: +err.toFixed(2), figma: [b.x, b.y, b.w, b.h].map(v => +v.toFixed(2)), page: [e.x, e.y, e.w, e.h].map(v => +v.toFixed(2)) });
    }
    deviations.sort((a, b) => b.err - a.err);
    const sizeOk = Math.abs(dom.w - node.size.x) <= tolerance && Math.abs(dom.h - node.size.y) <= tolerance;
    // text present
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const pageText = norm(dom.text);
    const missingText = [...expected.values()].filter(b => b.type === 'TEXT' && b.text?.trim() && !pageText.includes(norm(b.text).slice(0, 60))).map(b => b.text.slice(0, 60));
    // pixels vs the render from Figma's geometry
    const design = PNG.sync.read(await svgToPng(await nodeToSvg(fig.doc, node, { ctx }), { scale: 1 }));
    const img = PNG.sync.read(shot);
    const fit = (im, w, h) => { const o = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = Math.min(im.width - 1, Math.floor(x * im.width / w)), sy = Math.min(im.height - 1, Math.floor(y * im.height / h)); const i = (sy * im.width + sx) * 4, j = (y * w + x) * 4, a = im.data[i + 3] / 255; for (let c = 0; c < 3; c++) o[j + c] = im.data[i + c] * a + 255 * (1 - a); o[j + 3] = 255; } return { data: o, width: w, height: h }; };
    const A = fit(design, design.width, design.height), B = fit(img, design.width, design.height);
    const diff = new PNG({ width: design.width, height: design.height });
    let bad = 0;
    for (let i = 0; i < A.data.length; i += 4) {
      const d = Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2]));
      const g = (A.data[i] * 0.3 + A.data[i + 1] * 0.59 + A.data[i + 2] * 0.11) * 0.35 + 160;
      if (d > 24) { bad++; diff.data[i] = 255; diff.data[i + 1] = 0; diff.data[i + 2] = 0; } else { diff.data[i] = diff.data[i + 1] = diff.data[i + 2] = g; }
      diff.data[i + 3] = 255;
    }
    const s = Math.min(1, 800 / Math.max(design.width, design.height)), sw = Math.max(8, Math.round(design.width * s)), sh = Math.max(8, Math.round(design.height * s));
    const similarity = +ssim(fit(design, sw, sh), fit(img, sw, sh)).mssim.toFixed(4);
    const files = {};
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(files.page = join(outDir, 'implementation.png'), shot);
      writeFileSync(files.design = join(outDir, "design.png"), PNG.sync.write(design));
      writeFileSync(files.diff = join(outDir, 'diff.png'), PNG.sync.write(diff));
    }
    const tagged = dom.els.filter(e => expected.has(e.id)).length;
    return {
      url, selector: sel, frame: { id: frameId || ref, name: node.name, size: [node.size.x, node.size.y] }, page: { size: [+dom.w.toFixed(2), +dom.h.toFixed(2)], sizeOk },
      geometry: { tagged, compared: matched, withinTolerance: within, tolerance, deviations },
      missingText, pixels: { similarity, differingPct: +(100 * bad / (design.width * design.height)).toFixed(2) }, files,
    };
  } finally { await browser.close(); }
}

/** Human/agent-readable report. */
export function verifyReport(r) {
  const L = [`# Verification of "${r.frame.name}" (${r.frame.id}) against ${r.url}`, ''];
  L.push(`- Frame size: Figma ${r.frame.size.map(v => +v.toFixed(2)).join('×')}, page ${r.page.size.join('×')} ${r.page.sizeOk ? '✓' : '✗'}`);
  L.push(`- Elements tagged with data-figma-id: ${r.geometry.tagged}${r.geometry.tagged ? '' : ' — tag your elements with the Figma ids (data-figma-id="…", see spec.json / data-id in the export) so they can be checked'}`);
  L.push(`- Geometry: ${r.geometry.withinTolerance}/${r.geometry.compared} within ${r.geometry.tolerance}px of Figma`);
  L.push(`- Pixels vs the design: similarity ${r.pixels.similarity} (1 = identical), ${r.pixels.differingPct}% of pixels differ visibly${r.files.diff ? ` — diff image: ${r.files.diff} (red = different)` : ''}`);
  if (r.missingText.length) L.push(`- Text missing from the page: ${r.missingText.slice(0, 15).map(t => `"${t}"`).join(', ')}${r.missingText.length > 15 ? ` …+${r.missingText.length - 15}` : ''}`);
  if (r.geometry.deviations.length) {
    L.push('', `## Elements off by more than ${r.geometry.tolerance}px (largest first)`, '| id | layer | Figma x,y,w,h | page x,y,w,h | off by |', '|---|---|---|---|---|');
    for (const d of r.geometry.deviations.slice(0, 40)) L.push(`| ${d.id} | ${d.type} "${String(d.name).slice(0, 40)}" | ${d.figma.join(', ')} | ${d.page.join(', ')} | ${d.err}px |`);
    if (r.geometry.deviations.length > 40) L.push(`…and ${r.geometry.deviations.length - 40} more`);
  }
  const done = r.page.sizeOk && r.geometry.tagged > 0 && !r.geometry.deviations.length && !r.missingText.length && r.pixels.differingPct < 1;
  L.push('', done ? 'Result: matches the design.' : 'Result: fix the items above (use the exact values from get_frame / spec.json), then verify again.');
  return L.join('\n');
}
