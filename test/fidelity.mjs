#!/usr/bin/env node
// Fidelity test: how faithfully does the generated HTML/CSS reproduce the Figma frame?
//
//   node test/fidelity.mjs <file.fig> [frameId ...] [--limit N] [--out dir] [--pin-text]
//
// --pin-text sizes every text box exactly as Figma measured it. That removes font-metric differences
// (fonts the browser doesn't have) and measures the layout conversion itself.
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
import { Converter } from '../src/convert.mjs';
import { idOf, gid } from '../src/util.mjs';
const ssim = ssimPkg.ssim || ssimPkg.default?.ssim || ssimPkg;

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const limit = +opt('--limit', 8);
const pinText = args.includes('--pin-text'); if (pinText) args.splice(args.indexOf('--pin-text'), 1);
const outRoot = resolve(opt('--out', join(process.cwd(), 'fidelity-report')));
const [file, ...frameIds] = args;
if (!file) { console.error('usage: node test/fidelity.mjs <file.fig> [frameId ...] [--limit N] [--out dir]'); process.exit(1); }

/** Figma's absolute boxes for every layer in the (materialized) frame. */
function figmaBoxes(fig, node) {
  const conv = new Converter(fig.doc);
  const { root, cleanup } = conv.materialize(node);
  const boxes = new Map();
  try {
    const walk = (n, ox, oy, rotated) => {
      const t = n.transform || {};
      const isRoot = n === root;
      const x = isRoot ? 0 : ox + (t.m02 || 0), y = isRoot ? 0 : oy + (t.m12 || 0);
      const rot = rotated || (!isRoot && (Math.abs((t.m01 || 0)) > 1e-3 || Math.abs((t.m10 || 0)) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0));
      if (!rot) boxes.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name });
      for (const c of fig.doc.deck.getChildren(gid(n.guid))) walk(c, x, y, rot);
    };
    walk(root, 0, 0, false);
  } finally { cleanup(); }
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
  const dir = join(outRoot, `${id.replace(':', '-')}`);
  const t0 = Date.now();
  const r = await fig.getFrame(node, { outDir: dir, pinTextBoxes: pinText });
  const expected = figmaBoxes(fig, node);
  await page.goto(pathToFileURL(join(dir, 'index.html')).href, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const dom = await page.evaluate(() => {
    const root = document.body.firstElementChild; const rb = root.getBoundingClientRect();
    const els = [...document.querySelectorAll('[data-id]')].map(e => { const b = e.getBoundingClientRect(); return { id: e.dataset.id, x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, tag: e.tagName, transformed: getComputedStyle(e).transform !== 'none' }; });
    const imgs = [...document.images].map(i => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 }));
    return { els, imgs, text: root.innerText, w: rb.width, h: rb.height };
  });
  // geometry
  let matched = 0, exact = 0, close = 0; const errs = [], worst = [];
  for (const e of dom.els) {
    const b = expected.get(e.id); if (!b || e.transformed) continue;
    matched++;
    const err = Math.max(Math.abs(e.x - b.x), Math.abs(e.y - b.y), Math.abs(e.w - b.w), Math.abs(e.h - b.h));
    errs.push(err); if (err <= 2) exact++; if (err <= 8) close++;
    worst.push({ id: e.id, name: b.name, type: b.type, err: Math.round(err), figma: [b.x, b.y, b.w, b.h].map(Math.round), html: [e.x, e.y, e.w, e.h].map(Math.round) });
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
    geometry: { matched, exactPct: +(100 * exact / (matched || 1)).toFixed(1), within8pxPct: +(100 * close / (matched || 1)).toFixed(1), medianErrPx: errs[Math.floor(errs.length / 2)] ?? null, p90ErrPx: errs[Math.floor(errs.length * 0.9)] ?? null },
    text: { total: texts.length, found, pct: texts.length ? +(100 * found / texts.length).toFixed(1) : 100 },
    assets: { total: dom.imgs.length, broken: dom.imgs.filter(i => !i.ok).map(i => i.src) },
    visualSsim: visual === null ? null : +visual.toFixed(3),
    fonts: r.meta.fonts.map(f => `${f.family}${f.installed ? '' : ' (not installed)'}`),
    worst: worst.slice(0, 8),
  };
  results.push(res);
  console.log(`${id} "${node.name}" nodes=${res.nodes} geometry exact=${res.geometry.exactPct}% ≤8px=${res.geometry.within8pxPct}% median=${res.geometry.medianErrPx?.toFixed?.(1)}px text=${res.text.pct}% assets broken=${res.assets.broken.length}/${res.assets.total} ssim=${res.visualSsim} (${res.ms}ms)`);
}
await browser.close();

const avg = k => +(results.reduce((a, r) => a + k(r), 0) / results.length).toFixed(1);
const md = [`# Fidelity report — ${fig.doc.name}${pinText ? ' (text boxes pinned to Figma sizes)' : ''}`, '', `Frames: ${results.length} · avg geometry exact (≤2px) ${avg(r => r.geometry.exactPct)}% · ≤8px ${avg(r => r.geometry.within8pxPct)}% · text ${avg(r => r.text.pct)}% · broken assets ${results.reduce((a, r) => a + r.assets.broken.length, 0)} · avg SSIM ${avg(r => r.visualSsim ?? 0)}`, '',
  '| Frame | Size | Nodes | Geometry ≤2px | ≤8px | Median err | Text | Broken assets | SSIM vs render | Fonts |', '|---|---|---|---|---|---|---|---|---|---|',
  ...results.map(r => `| ${r.id} ${r.name} | ${r.size} | ${r.nodes} | ${r.geometry.exactPct}% | ${r.geometry.within8pxPct}% | ${r.geometry.medianErrPx?.toFixed?.(1)}px | ${r.text.pct}% | ${r.assets.broken.length}/${r.assets.total} | ${r.visualSsim} | ${r.fonts.join(', ')} |`),
  '', '## Largest geometry deviations per frame', ...results.flatMap(r => [`### ${r.id} ${r.name}`, ...r.worst.map(w => `- ${w.id} ${w.type} "${w.name}" err ${w.err}px — figma [x,y,w,h] ${w.figma.join(',')} vs html ${w.html.join(',')}`)])].join('\n');
writeFileSync(join(outRoot, 'REPORT.md'), md + '\n');
writeFileSync(join(outRoot, 'report.json'), JSON.stringify(results, null, 1));
console.log(`\nReport: ${join(outRoot, 'REPORT.md')}`);
