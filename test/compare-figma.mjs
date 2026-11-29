#!/usr/bin/env node
// Compare openfig-mcp's output with images exported from Figma itself.
//
//   node test/compare-figma.mjs <file.fig> <folder of Figma PNG exports> [--out dir] [--only name,…]
//
// Each PNG is matched to the node with the same name and size (1x exports). For every pair it writes:
//   figma.png    Figma's export (copied)
//   preview.png  openfig-mcp's render of the node (render_frame / preview.png)
//   html.png     the exported index.html, laid out in Edge/Chrome and screenshotted
//   diff-*.png   where they differ: the Figma image dimmed, differing pixels in red
// and REPORT.md with SSIM and the share of visibly different pixels.
import { chromium } from 'playwright-core';
import { PNG } from 'pngjs';
import ssimPkg from 'ssim.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, copyFileSync } from 'fs';
import { join, resolve, basename } from 'path';
import { pathToFileURL } from 'url';
import { FigFile } from '../src/index.mjs';
import { renderSvg, svgToPng } from '../src/render.mjs';
import { idOf } from '../src/util.mjs';

const ssim = ssimPkg.ssim || ssimPkg.default?.ssim || ssimPkg;
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const outRoot = resolve(opt('--out', 'figma-comparison'));
const only = opt('--only', null)?.split(',');
const [file, refDir] = args;
if (!file || !refDir) { console.error('usage: node test/compare-figma.mjs <file.fig> <figma-png-folder> [--out dir] [--only a,b]'); process.exit(1); }

const fig = await FigFile.open(file);
const browserPath = process.env.CHROME_PATH || ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);
const browser = await chromium.launch({ executablePath: browserPath, headless: true });

const read = p => PNG.sync.read(readFileSync(p));
/** Image scaled to w×h (nearest neighbour), RGBA flattened on white. */
function fit(img, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.min(img.width - 1, Math.floor(x * img.width / w)), sy = Math.min(img.height - 1, Math.floor(y * img.height / h));
    const i = (sy * img.width + sx) * 4, o = (y * w + x) * 4, a = img.data[i + 3] / 255;
    for (let c = 0; c < 3; c++) out[o + c] = img.data[i + c] * a + 255 * (1 - a);
    out[o + 3] = 255;
  }
  return { data: out, width: w, height: h };
}
/** SSIM (on a ≤800px copy), % of pixels differing by >24/255 in any channel, and a diff image. */
function compare(ref, img) {
  const W = ref.width, H = ref.height;
  const a = fit(ref, W, H), b = fit(img, W, H);
  const diff = new PNG({ width: W, height: H });
  let bad = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    const g = (a.data[i] * 0.3 + a.data[i + 1] * 0.59 + a.data[i + 2] * 0.11) * 0.35 + 160;
    if (d > 24) { bad++; diff.data[i] = 255; diff.data[i + 1] = 0; diff.data[i + 2] = 0; }
    else { diff.data[i] = diff.data[i + 1] = diff.data[i + 2] = g; }
    diff.data[i + 3] = 255;
  }
  const s = Math.min(1, 800 / Math.max(W, H)), sw = Math.max(8, Math.round(W * s)), sh = Math.max(8, Math.round(H * s));
  return { ssim: +ssim(fit(ref, sw, sh), fit(img, sw, sh)).mssim.toFixed(4), diffPct: +(100 * bad / (W * H)).toFixed(2), diff };
}

const pool = fig.doc.nodes.filter(n => ['FRAME', 'SECTION', 'SYMBOL', 'INSTANCE', 'GROUP'].includes(n.type) && !fig.doc.isInternal(n));
const results = [];
for (const name of readdirSync(refDir).filter(f => /\.png$/i.test(f))) {
  const base = basename(name, '.png');
  if (only && !only.includes(base)) continue;
  const ref = read(join(refDir, name));
  const key = base.replace(/-\d+$/, ''); // "5-1.png" = a second export of a node named "5"
  const cands = pool.filter(n => n.name === key && Math.round(n.size.x) === ref.width && Math.round(n.size.y) === ref.height);
  if (!cands.length) { console.log(`${name}: no node named "${key}" with size ${ref.width}x${ref.height}`); continue; }
  const dir = join(outRoot, base);
  mkdirSync(dir, { recursive: true });
  // several candidates (duplicate names): keep the one whose render matches best
  let best = null;
  for (const node of cands) {
    const r = await renderSvg(fig.doc, node);
    const png = await svgToPng(r.svg, { scale: 1 });
    const c = compare(ref, PNG.sync.read(png));
    if (!best || c.ssim > best.c.ssim) best = { node, png, c };
  }
  const { node } = best;
  copyFileSync(join(refDir, name), join(dir, 'figma.png'));
  writeFileSync(join(dir, 'preview.png'), best.png);
  writeFileSync(join(dir, 'diff-preview.png'), PNG.sync.write(best.c.diff));
  // exported HTML in a real browser
  const exp = join(dir, 'export');
  await fig.getFrame(node, { outDir: exp, render: false, maxChars: 1e6 });
  const page = await browser.newPage({ viewport: { width: Math.ceil(node.size.x), height: Math.ceil(node.size.y) }, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(join(exp, 'index.html')).href, { waitUntil: 'networkidle' }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const shot = await (await page.$('body > *')).screenshot();
  await page.close();
  writeFileSync(join(dir, 'html.png'), shot);
  const h = compare(ref, PNG.sync.read(shot));
  writeFileSync(join(dir, 'diff-html.png'), PNG.sync.write(h.diff));
  const res = { name: base, id: idOf(node), type: node.type, size: `${ref.width}x${ref.height}`, preview: { ssim: best.c.ssim, diffPct: best.c.diffPct }, html: { ssim: h.ssim, diffPct: h.diffPct } };
  results.push(res);
  console.log(`${base} (${res.id}) preview ssim=${res.preview.ssim} diff=${res.preview.diffPct}% | html ssim=${res.html.ssim} diff=${res.html.diffPct}%`);
}
await browser.close();
const md = ['# Comparison with Figma exports', '', `File: ${fig.doc.name}. Reference images: \`${resolve(refDir)}\` (exported from Figma at 1x).`, '',
  'SSIM: structural similarity (1 = identical). Diff: share of pixels that differ by more than 24/255 in any channel (red in the diff images).', '',
  '| Image | Node | Size | preview SSIM | preview diff | HTML SSIM | HTML diff |', '|---|---|---|---|---|---|---|',
  ...results.map(r => `| ${r.name} | ${r.id} ${r.type} | ${r.size} | ${r.preview.ssim} | ${r.preview.diffPct}% | ${r.html.ssim} | ${r.html.diffPct}% |`)].join('\n');
mkdirSync(outRoot, { recursive: true });
writeFileSync(join(outRoot, 'REPORT.md'), md + '\n');
writeFileSync(join(outRoot, 'report.json'), JSON.stringify(results, null, 1));
console.log(`\nReport: ${join(outRoot, 'REPORT.md')}`);
