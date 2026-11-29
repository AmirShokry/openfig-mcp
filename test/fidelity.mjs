#!/usr/bin/env node
// Fidelity test: how faithfully does the generated HTML/CSS reproduce the Figma frame?
//
//   node test/fidelity.mjs <file.fig> [frameId ...] [--limit N] [--out dir] [--fluid-text]
//
// By default the export sizes every text box as Figma measured it (textSizing 'exact'), so the layout
// can match the file exactly. --fluid-text tests the 'fluid' option instead: hug-sized text is measured
// by the browser, so results depend on the fonts installed in the test browser.
//
// Ground truth = the layout Figma itself stored in the file (absolute x/y/width/height of every
// layer, with instance overrides applied). For each frame we:
//   1. export it (index.html + styles.css + assets) with openfig-mcp
//   2. lay the HTML out in a real browser (Edge/Chrome via playwright-core)
//   3. compare every element's box with Figma's box           -> geometry score
//   4. check every visible text string is present in the page  -> text score
//   5. check every <img> asset loads                           -> asset score
//   6. SSIM between the browser screenshot and openfig's render -> visual score (approximate:
//      both are re-implementations; fonts missing from Google Fonts fall back)
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import ssimPkg from 'ssim.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { FigFile } from '../src/index.mjs';
import { Converter, rotatedBox } from '../src/convert.mjs';
import { idOf, gid } from '../src/util.mjs';
const ssim = ssimPkg.ssim || ssimPkg.default?.ssim || ssimPkg;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const limit = +opt('--limit', 8);
const fluidText = args.includes('--fluid-text'); if (fluidText) args.splice(args.indexOf('--fluid-text'), 1);
const outRoot = resolve(opt('--out', join(process.cwd(), 'fidelity-report')));
const [file, ...frameIds] = args;
if (!file) { console.error('usage: node test/fidelity.mjs <file.fig> [frameId ...] [--limit N] [--out dir]'); process.exit(1); }

/** Figma's absolute boxes for every layer in the (materialized) frame. */
function figmaBoxes(fig, node) {
  const conv = new Converter(fig.doc);
  const { root, cleanup } = conv.materialize(node);
  const boxes = new Map(), rotatedSet = new Map();
  try {
    const walk = (n, ox, oy, rotated) => {
      const t = n.transform || {};
      const isRoot = n === root;
      const x = isRoot ? 0 : ox + (t.m02 || 0), y = isRoot ? 0 : oy + (t.m12 || 0);
      const rot = rotated || (!isRoot && (Math.abs((t.m01 || 0)) > 1e-3 || Math.abs((t.m10 || 0)) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0));
      if (!rot) boxes.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name });
      else {
        // inside a rotated/skewed layer: compared in unrotated coordinates (see the second pass)
        const rb = !isRoot && rotatedBox(n);
        rotatedSet.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name, aabb: rb ? { x: ox + rb.x - rb.pad.w, y: oy + rb.y - rb.pad.h, w: rb.w + 2 * rb.pad.w, h: rb.h + 2 * rb.pad.h } : null });
      }
      for (const c of fig.doc.deck.getChildren(gid(n.guid))) walk(c, x, y, rot);
    };
    walk(root, 0, 0, false);
  } finally { cleanup(); }
  boxes.rotated = rotatedSet;
  return boxes;
}

function toGray(png, w, h) {
  // nearest-neighbour resample to w×h RGBA
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.min(png.width - 1, Math.floor(x * png.width / w)), sy = Math.min(png.height - 1, Math.floor(y * png.height / h));
    const si = (sy * png.width + sx) * 4, di = (y * w + x) * 4;
    const a = png.data[si + 3] / 255;
    for (let k = 0; k < 3; k++) out[di + k] = png.data[si + k] * a + 255 * (1 - a);
    out[di + 3] = 255;
  }
  return { data: out, width: w, height: h };
}

async function launch() {
  const exe = process.env.CHROME_PATH;
  if (exe) return chromium.launch({ executablePath: exe });
  for (const channel of ['msedge', 'chrome', 'chromium']) { try { return await chromium.launch({ channel }); } catch {} }
  throw new Error('No Chromium-based browser found. Set CHROME_PATH.');
}

const fig = await FigFile.open(file);
const frames = frameIds.length ? frameIds : fig.listFrames().filter(f => f.kind === 'screen').slice(0, limit).map(f => f.id);
mkdirSync(outRoot, { recursive: true });
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1200 } });
const results = [];

for (const id of frames) {
  const node = fig.findNode(id);
  const dir = join(outRoot, `${id.replace(/[:;]/g, '-')}`);
  const t0 = Date.now();
  const r = await fig.getFrame(node, { outDir: dir, textSizing: fluidText ? 'fluid' : 'exact' });
  const expected = figmaBoxes(fig, node);
  const rotatedIds = expected.rotated;
  await page.goto(pathToFileURL(join(dir, 'index.html')).href, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const dom = await page.evaluate(() => {
    const root = document.body.firstElementChild; const rb = root.getBoundingClientRect();
    const els = [...document.querySelectorAll('[data-id]')].map(e => { const b = e.getBoundingClientRect(); return { id: e.dataset.id, x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, tag: e.tagName, transformed: getComputedStyle(e).transform !== 'none' }; });
    const imgs = [...document.images].map(i => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 }));
    return { els, imgs, text: root.innerText, w: rb.width, h: rb.height };
  });
  // second pass for layers inside rotated/skewed layers: with every CSS transform removed, each layer
  // sits at its unrotated position, which is how Figma stores it (relative to the rotated parent)
  const flat = await page.evaluate(() => {
    const st = document.createElement('style'); st.textContent = '[data-id] { transform: none !important; }'; document.head.appendChild(st);
    const rb = document.body.firstElementChild.getBoundingClientRect();
    const out = [...document.querySelectorAll('[data-id]')].map(e => { const b = e.getBoundingClientRect(); return { id: e.dataset.id, x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, tag: e.tagName }; });
    st.remove();
    return out;
  });
  const flatById = new Map(flat.map(e => [e.id, e]));
  // geometry
  let rotatedSkipped = 0, matched = 0, exact = 0, close = 0, sub = 0; const errs = [], worst = [];
  for (let e of dom.els) {
    let b = expected.get(e.id);
    if (!b && rotatedIds.has(e.id) || e.transformed) {
      const r0 = rotatedIds.get(e.id), f0 = flatById.get(e.id);
      if (!r0 || !f0) { rotatedSkipped++; continue; }
      // icons/lines exported pre-rotated: an <img> without its own CSS transform, sized to the rotated
      // bounding box (plus the visible stroke of zero-width lines); everything else: unrotated position
      b = f0.tag === 'IMG' && !e.transformed && r0.aabb ? { ...r0, ...r0.aabb } : r0;
      e = f0;
    }
    if (!b) continue;
    matched++;
    const err = Math.max(Math.abs(e.x - b.x), Math.abs(e.y - b.y), Math.abs(e.w - b.w), Math.abs(e.h - b.h));
    errs.push(err); if (err <= 0.1) sub++; if (err <= 2) exact++; if (err <= 8) close++;
    const r2 = v => Math.round(v * 100) / 100;
    worst.push({ id: e.id, name: b.name, type: b.type, err: r2(err), figma: [b.x, b.y, b.w, b.h].map(r2), html: [e.x, e.y, e.w, e.h].map(r2) });
  }
  errs.sort((a, b) => a - b);
  worst.sort((a, b) => b.err - a.err);
  // text
  const norm = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const pageText = norm(dom.text);
  const texts = []; const walkT = s => { if (s.type === 'TEXT' && s.text?.trim()) texts.push(s.text); (s.children || []).forEach(walkT); }; walkT(r.spec);
  const textsTransformed = texts.map(t => norm(t));
  const found = textsTransformed.filter(t => pageText.includes(t) || pageText.includes(t.slice(0, 40))).length;
  // visual
  const el = await page.$('body > *');
  const shot = await el.screenshot();
  writeFileSync(join(dir, 'html.png'), shot);
  let visual = null;
  if (existsSync(join(dir, 'preview.png'))) {
    const a = PNG.sync.read(shot), b = PNG.sync.read(readFileSync(join(dir, 'preview.png')));
    const W = 600, H = Math.max(50, Math.round(W * b.height / b.width));
    visual = ssim(toGray(a, W, H), toGray(b, W, H)).mssim;
  }
  const res = {
    id, name: node.name, size: `${Math.round(node.size.x)}x${Math.round(node.size.y)}`, nodes: r.meta.stats.nodes, ms: Date.now() - t0,
    geometry: { matched, rotatedSkipped, within01: sub, within2: exact, within01pxPct: +(100 * sub / (matched || 1)).toFixed(1), exactPct: +(100 * exact / (matched || 1)).toFixed(1), within8pxPct: +(100 * close / (matched || 1)).toFixed(1), medianErrPx: errs[Math.floor(errs.length / 2)] ?? null, p90ErrPx: errs[Math.floor(errs.length * 0.9)] ?? null },
    text: { total: texts.length, found, pct: texts.length ? +(100 * found / texts.length).toFixed(1) : 100 },
    assets: { total: dom.imgs.length, broken: dom.imgs.filter(i => !i.ok).map(i => i.src) },
    visualSsim: visual === null ? null : +visual.toFixed(3),
    fonts: r.meta.fonts.map(f => `${f.family}${f.installed ? '' : ' (not installed)'}`),
    worst: worst.slice(0, 8),
    // every element more than 2px off, in document order (the first one is usually the cause)
    deviations: worst.filter(w => w.err > 0.1).sort((x, y) => dom.els.findIndex(e => e.id === x.id) - dom.els.findIndex(e => e.id === y.id)),
  };
  results.push(res);
  console.log(`${id} "${node.name}" nodes=${res.nodes} geometry ≤0.1px=${res.geometry.within01pxPct}% ≤2px=${res.geometry.exactPct}% ≤8px=${res.geometry.within8pxPct}% median=${res.geometry.medianErrPx?.toFixed?.(1)}px text=${res.text.pct}% assets broken=${res.assets.broken.length}/${res.assets.total} ssim=${res.visualSsim} (${res.ms}ms)`);
}
await browser.close();

const avg = k => +(results.reduce((a, r) => a + k(r), 0) / results.length).toFixed(1);
const tot = f => results.reduce((a, r) => a + (f(r) || 0), 0);
const pct = f => (100 * tot(f) / (tot(r => r.geometry.matched) || 1)).toFixed(2);
const md = [`# Fidelity report — ${fig.doc.name}${fluidText ? ' (fluid text: sized by the fonts in the test browser)' : ''}`, '', `Elements compared: ${tot(r => r.geometry.matched)} (rotated/skewed layers excluded: ${tot(r => r.geometry.rotatedSkipped)}) · within 0.1px ${pct(r => r.geometry.within01)}% · within 2px ${pct(r => r.geometry.within2)}% (element-weighted)`, '', `Frames: ${results.length} · avg geometry exact (≤2px) ${avg(r => r.geometry.exactPct)}% · ≤8px ${avg(r => r.geometry.within8pxPct)}% · text ${avg(r => r.text.pct)}% · broken assets ${results.reduce((a, r) => a + r.assets.broken.length, 0)} · avg SSIM ${avg(r => r.visualSsim ?? 0)}`, '',
  '| Frame | Size | Nodes | ≤0.1px | Geometry ≤2px | ≤8px | Median err | Text | Broken assets | SSIM vs render | Fonts |', '|---|---|---|---|---|---|---|---|---|---|---|',
  ...results.map(r => `| ${r.id} ${r.name} | ${r.size} | ${r.nodes} | ${r.geometry.within01pxPct}% | ${r.geometry.exactPct}% | ${r.geometry.within8pxPct}% | ${r.geometry.medianErrPx?.toFixed?.(1)}px | ${r.text.pct}% | ${r.assets.broken.length}/${r.assets.total} | ${r.visualSsim} | ${r.fonts.join(', ')} |`),
  '', '## Largest geometry deviations per frame', ...results.flatMap(r => [`### ${r.id} ${r.name}`, ...r.worst.map(w => `- ${w.id} ${w.type} "${w.name}" err ${w.err}px — figma [x,y,w,h] ${w.figma.join(',')} vs html ${w.html.join(',')}`)])].join('\n');
writeFileSync(join(outRoot, 'REPORT.md'), md + '\n');
writeFileSync(join(outRoot, 'report.json'), JSON.stringify(results, null, 1));
console.log(`\nReport: ${join(outRoot, 'REPORT.md')}`);
