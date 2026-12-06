// Verify an implementation against the Figma design: geometry of every tagged element and a pixel
// comparison with the render from Figma's own geometry. Uses an installed Edge/Chrome (CHROME_PATH).
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { Converter } from './convert.mjs';
import { gid } from './util.mjs';
import { nodeToSvg, svgToPng } from './render.mjs';
import { radii } from './svg.mjs';
import { weightOf } from './fonts.mjs';

export const UI_LIBRARY_NOTE = 'If an element comes from a UI library (MUI, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…), a difference here usually means the library\'s default (radius, padding, shadow, border, color, typography) is winning over the design. The Figma value is the target: override it in the project\'s own code (theme overrides, the component\'s style props/classes, or a local wrapper component), never by editing node_modules or the library\'s files. Keep a list of every library default you overrode (component, property, library default → Figma value, file changed) and give it to the user when you finish.';

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
];
export const findBrowser = () => process.env.CHROME_PATH || BROWSERS.find(existsSync) || null;

/**
 * The visual style Figma gives a layer, in the terms the browser computes: corner radii, background
 * (single solid fill), border/shadow presence, opacity and, for text, color and typography.
 * Colors bound to variables are resolved in the layer's active modes.
 */
function figmaStyle(doc, n, modes, conv) {
  const visible = list => (list || []).filter(p => p.visible !== false && (p.opacity ?? 1) > 0);
  const color = p => {
    const c = doc.paintColor(p, modes);
    return { r: Math.round((c.r ?? 0) * 255), g: Math.round((c.g ?? 0) * 255), b: Math.round((c.b ?? 0) * 255), a: +c.a.toFixed(3) };
  };
  const fills = visible(n.fillPaints), strokes = visible(n.strokePaints);
  // an effect style is the source of truth (the layer keeps a copy that can be stale or empty)
  const est = doc.styleRef?.(n.styleIdForEffect);
  const fx = ((est?.effects?.length ? est.effects : n.effects) || []).filter(e => e.visible !== false);
  const st = { opacity: +(n.opacity ?? 1).toFixed(3) };
  const strokeW = conv ? Math.max(...conv.strokeSides(n).sides) : n.borderStrokeWeightsIndependent ? Math.max(n.borderTopWeight || 0, n.borderRightWeight || 0, n.borderBottomWeight || 0, n.borderLeftWeight || 0) : (n.strokeWeight || 0);
  st.border = strokes.length && strokeW > 0 ? +strokeW.toFixed(2) : 0;
  st.shadow = fx.some(e => e.type === 'DROP_SHADOW');
  if (n.type === 'TEXT') {
    st.text = true;
    st.mixed = (n.textData?.characterStyleIDs || []).some(id => id);
    if (fills.length === 1 && fills[0].type === 'SOLID') st.color = color(fills[0]);
    st.fontSize = n.fontSize;
    st.fontWeight = n.fontName ? weightOf(n.fontName.style) : undefined;
    const lh = n.lineHeight;
    if (lh?.units === 'PIXELS') st.lineHeight = lh.value;
    else if (lh?.units === 'PERCENT' && lh.value !== 100) st.lineHeight = n.fontSize * lh.value / 100;
    const ls = n.letterSpacing;
    st.letterSpacing = ls ? (ls.units === 'PERCENT' ? n.fontSize * ls.value / 100 : ls.value || 0) : 0;
  } else {
    if (['FRAME', 'RECTANGLE', 'ROUNDED_RECTANGLE', 'INSTANCE', 'SYMBOL'].includes(n.type)) {
      st.radius = radii(n);
      const half = Math.min(n.size?.x || 0, n.size?.y || 0) / 2;
      st.pill = st.radius.map(r => half > 0 && r >= half - 0.01); // fully rounded side: a pill at any size
    }
    st.background = !fills.length ? 'none' : fills.length === 1 && fills[0].type === 'SOLID' ? color(fills[0]) : 'other';
  }
  return st;
}

/** Figma's box (x, y, w, h relative to the frame) for every layer, keyed by Figma id (incl. instance paths). */
function figmaBoxes(doc, node, ctx) {
  const conv = new Converter(doc);
  const { root, cleanup } = conv.materialize(node, ctx);
  const boxes = new Map();
  try {
    const walk = (n, ox, oy, rotated, inherited) => {
      const modes = doc.modesFrom(n, inherited);
      const t = n.transform || {};
      const isRoot = n === root;
      const x = isRoot ? 0 : ox + (t.m02 || 0), y = isRoot ? 0 : oy + (t.m12 || 0);
      const rot = rotated || (!isRoot && (Math.abs(t.m01 || 0) > 1e-3 || Math.abs(t.m10 || 0) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0));
      boxes.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name, rotated: rot, text: n.type === 'TEXT' ? n.textData?.characters : undefined, style: figmaStyle(doc, n, modes, conv) });
      for (const c of doc.deck.getChildren(gid(n.guid))) walk(c, x, y, rot, modes);
    };
    walk(root, 0, 0, false, ctx?.modes || new Map());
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
 * @param opts.steps      actions run after load, before comparing, to reach the state the frame shows
 *                        (see runSteps): [{ action: 'click', selector: '#star' }, { action: 'hover', text: 'Save' }]
 */
export async function verifyImplementation(fig, ref, target, { selector, tolerance = 0.5, outDir, waitMs = 0, steps = [] } = {}) {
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
    const stepsRun = await runSteps(page, steps);
    const sel = selector || (frameId && await page.$(`[data-figma-id="${frameId}"]`) ? `[data-figma-id="${frameId}"]` : (frameId && await page.$(`[data-id="${frameId}"]`) ? `[data-id="${frameId}"]` : 'body > *'));
    const rootEl = await page.$(sel);
    if (!rootEl) throw new Error(`No element matches "${sel}" on ${url}`);
    const dom = await page.evaluate(s => {
      const root = document.querySelector(s); const rb = root.getBoundingClientRect();
      const px = (v, ref) => /%$/.test(v) ? parseFloat(v) * ref / 100 : parseFloat(v) || 0;
      // outer (non-inset, visible) shadows in a box-shadow list
      const outerShadow = v => v !== 'none' && v.split(/,(?![^(]*\))/).some(p => !/\binset\b/.test(p) && !/rgba\([^)]*,\s*0\)|transparent/.test(p));
      const tagged = [root, ...root.querySelectorAll('[data-figma-id], [data-id]')].filter(e => e.hasAttribute('data-figma-id') || e.hasAttribute('data-id'));
      const els = tagged.map(e => {
        const b = e.getBoundingClientRect(), cs = getComputedStyle(e), m = Math.min(b.width, b.height);
        const style = {
          radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(v => Math.min(px(v.split(' ')[0], b.width), m / 2)),
          pill: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(v => m > 0 && px(v.split(' ')[0], b.width) >= m / 2 - 0.01),
          media: /^(img|svg|canvas|video|picture|object|iframe)$/i.test(e.tagName),
          background: cs.backgroundColor, backgroundImage: cs.backgroundImage !== 'none',
          border: Math.max(...['Top', 'Right', 'Bottom', 'Left'].map(k => cs[`border${k}Style`] === 'none' ? 0 : parseFloat(cs[`border${k}Width`]) || 0), cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth) || 0),
          insetShadow: /\binset\b/.test(cs.boxShadow), textStroke: parseFloat(cs.webkitTextStrokeWidth) || 0,
          shadow: outerShadow(cs.boxShadow) || /drop-shadow/.test(cs.filter) || (cs.textShadow !== 'none' && outerShadow(cs.textShadow)),
          opacity: +cs.opacity, color: cs.color, fontSize: parseFloat(cs.fontSize), fontWeight: +cs.fontWeight,
          lineHeight: cs.lineHeight === 'normal' ? null : parseFloat(cs.lineHeight), letterSpacing: cs.letterSpacing === 'normal' ? 0 : parseFloat(cs.letterSpacing),
        };
        return { id: e.getAttribute('data-figma-id') || e.getAttribute('data-id'), x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, transformed: cs.transform !== 'none', style };
      });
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
    // styles: what the browser computes vs what Figma has (catches UI-library defaults winning over the design)
    const styleDiffs = [];
    let styled = 0;
    for (const e of dom.els) {
      const b = expected.get(e.id);
      if (!b?.style) continue;
      styled++;
      const d = styleDiff(b.style, e.style, tolerance);
      if (d.length) styleDiffs.push({ id: e.id, name: b.name, type: b.type, diffs: d });
    }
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
      url, selector: sel, steps: stepsRun, frame: { id: frameId || ref, name: node.name, size: [node.size.x, node.size.y] }, page: { size: [+dom.w.toFixed(2), +dom.h.toFixed(2)], sizeOk },
      geometry: { tagged, compared: matched, withinTolerance: within, tolerance, deviations },
      styles: { compared: styled, deviations: styleDiffs },
      missingText, pixels: { similarity, differingPct: +(100 * bad / (design.width * design.height)).toFixed(2) }, files,
    };
  } finally { await browser.close(); }
}

/**
 * Run the steps that bring the page to the state the frame shows (a toggle on, a star filled, a menu open).
 * Each step: { action: 'click' | 'dblclick' | 'hover' | 'focus' | 'fill' | 'press' | 'check' | 'uncheck' | 'wait',
 *   selector?: CSS selector, text?: visible text (used when there is no selector), nth?: which match (default 0),
 *   value?: for fill, key?: for press (e.g. "Enter"; without a target it goes to the page), ms?: for wait }.
 * A step that finds nothing fails with its number and target. Returns the steps as run (for the report).
 */
export async function runSteps(page, steps = []) {
  const done = [];
  for (const [i, s] of steps.entries()) {
    const what = s.selector ? `"${s.selector}"` : s.text ? `text "${s.text}"` : 'the page';
    const label = `step ${i + 1} (${s.action}${s.selector || s.text ? ` ${what}` : ''})`;
    if (s.action === 'wait') { await page.waitForTimeout(s.ms ?? 300); done.push(`wait ${s.ms ?? 300}ms`); continue; }
    if (s.action === 'press' && !s.selector && !s.text) { await page.keyboard.press(s.key || 'Enter'); await page.waitForTimeout(150); done.push(`press ${s.key || 'Enter'}`); continue; }
    if (!s.selector && !s.text) throw new Error(`${label}: give a selector or text to act on.`);
    const loc = (s.selector ? page.locator(s.selector) : page.getByText(s.text, { exact: false })).nth(s.nth ?? 0);
    try {
      await loc.waitFor({ state: 'attached', timeout: 5000 });
      if (s.action === 'click') await loc.click({ timeout: 5000 });
      else if (s.action === 'dblclick') await loc.dblclick({ timeout: 5000 });
      else if (s.action === 'hover') await loc.hover({ timeout: 5000 });
      else if (s.action === 'focus') await loc.focus({ timeout: 5000 });
      else if (s.action === 'fill') await loc.fill(String(s.value ?? ''), { timeout: 5000 });
      else if (s.action === 'press') await loc.press(s.key || 'Enter', { timeout: 5000 });
      else if (s.action === 'check') await loc.check({ timeout: 5000 });
      else if (s.action === 'uncheck') await loc.uncheck({ timeout: 5000 });
      else throw new Error(`unknown action "${s.action}"`);
    } catch (e) { throw new Error(`${label} failed: ${String(e.message).split('\n')[0]}`); }
    await page.waitForTimeout(150); // let transitions/state updates settle
    done.push(`${s.action} ${what}${s.action === 'fill' ? ` = "${s.value ?? ''}"` : s.action === 'press' ? ` ${s.key || 'Enter'}` : ''}`);
  }
  return done;
}

const parseColor = v => {
  const m = String(v || '').match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return { r, g, b, a };
};
const fmtColor = c => !c || c === 'none' ? 'none' : c === 'other' ? 'gradient/image/several fills' : c.a < 1 ? `rgba(${c.r}, ${c.g}, ${c.b}, ${+c.a.toFixed(2)})` : `#${[c.r, c.g, c.b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const sameColor = (a, b) => !!a && !!b && ((a.a < 0.01 && b.a < 0.01) || (Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b)) <= 3 && Math.abs(a.a - b.a) <= 0.02));

/**
 * [property, Figma value, page value] for each style the page renders differently from Figma.
 * @param f  Figma style (figmaStyle)   @param p  computed style collected in the page
 */
export function styleDiff(f, p, tolerance = 0.5) {
  const out = [];
  const num = (k, fv, pv) => { if (fv != null && pv != null && Math.abs(fv - pv) > tolerance) out.push([k, `${+fv.toFixed(2)}px`, `${+pv.toFixed(2)}px`]); };
  // an image (icon, exported layer) carries its own shape and paint: only its opacity is comparable
  if (p.media) {
    if (p.opacity != null && Math.abs((f.opacity ?? 1) - p.opacity) > 0.02) out.push(['opacity', String(f.opacity ?? 1), String(p.opacity)]);
    return out;
  }
  const pPainted = (parseColor(p.background)?.a > 0.01) || p.backgroundImage || p.border || p.insetShadow || p.shadow;
  const fPainted = (f.background && f.background !== 'none') || f.border || f.shadow;
  // corners only show where something is painted
  if (f.radius && p.radius && (fPainted || pPainted) && f.radius.some((r, i) => !(f.pill?.[i] && p.pill?.[i]) && Math.abs(r - p.radius[i]) > tolerance)) {
    const fmt = r => r.every(v => Math.abs(v - r[0]) < 0.01) ? `${+r[0].toFixed(2)}px` : r.map(v => `${+v.toFixed(2)}px`).join(' ');
    out.push(['border-radius', fmt(f.radius), fmt(p.radius)]);
  }
  if (f.background !== undefined && !p.backgroundImage) {
    const pc = parseColor(p.background);
    const painted = pc && pc.a > 0.01;
    if (f.background === 'none') { if (painted) out.push(['background', 'none', fmtColor(pc)]); }
    else if (f.background !== 'other' && !sameColor(f.background, pc)) out.push(['background', fmtColor(f.background), painted ? fmtColor(pc) : 'none']);
  }
  if (f.text) { if (!!f.border !== !!p.textStroke) out.push(['text stroke', f.border ? `${f.border}px` : 'none', p.textStroke ? `${p.textStroke}px` : 'none']); }
  else if (f.border && !p.border && !p.insetShadow) out.push(['border', `${f.border}px`, 'none']);
  else if (!f.border && p.border) out.push(['border', 'none', `${p.border}px`]);
  if (!!f.shadow !== !!p.shadow) out.push(['shadow', f.shadow ? 'drop shadow' : 'none', p.shadow ? 'shadow' : 'none']);
  if (p.opacity != null && Math.abs((f.opacity ?? 1) - p.opacity) > 0.02) out.push(['opacity', String(f.opacity ?? 1), String(p.opacity)]);
  if (f.text && !f.mixed) {
    const pc = parseColor(p.color);
    if (f.color && !sameColor(f.color, pc)) out.push(['color', fmtColor(f.color), fmtColor(pc)]);
    num('font-size', f.fontSize, p.fontSize);
    if (f.fontWeight && p.fontWeight && Math.abs(f.fontWeight - p.fontWeight) >= 100) out.push(['font-weight', String(f.fontWeight), String(p.fontWeight)]);
    if (f.lineHeight != null) num('line-height', f.lineHeight, p.lineHeight);
    // letter spacing adds up along the line: compare it closely
    if (f.letterSpacing != null && p.letterSpacing != null && Math.abs(f.letterSpacing - p.letterSpacing) > 0.05) out.push(['letter-spacing', `${+f.letterSpacing.toFixed(2)}px`, `${+p.letterSpacing.toFixed(2)}px`]);
  }
  return out;
}

/** Human/agent-readable report. */
export function verifyReport(r) {
  const L = [`# Verification of "${r.frame.name}" (${r.frame.id}) against ${r.url}`, ''];
  if (r.steps?.length) L.push(`- Compared after: ${r.steps.join(' → ')}`);
  L.push(`- Frame size: Figma ${r.frame.size.map(v => +v.toFixed(2)).join('×')}, page ${r.page.size.join('×')} ${r.page.sizeOk ? '✓' : '✗'}`);
  L.push(`- Elements tagged with data-figma-id: ${r.geometry.tagged}${r.geometry.tagged ? '' : ' — tag your elements with the Figma ids (data-figma-id="…", see spec.json / data-id in the export) so they can be checked'}`);
  L.push(`- Geometry: ${r.geometry.withinTolerance}/${r.geometry.compared} within ${r.geometry.tolerance}px of Figma`);
  L.push(`- Pixels vs the design: similarity ${r.pixels.similarity} (1 = identical), ${r.pixels.differingPct}% of pixels differ visibly${r.files.diff ? ` — diff image: ${r.files.diff} (red = different)` : ''}`);
  L.push(`- Styles: ${r.styles.compared - r.styles.deviations.length}/${r.styles.compared} tagged elements render with Figma's radius, background, border, shadow, opacity and text style`);
  if (r.missingText.length) L.push(`- Text missing from the page: ${r.missingText.slice(0, 15).map(t => `"${t}"`).join(', ')}${r.missingText.length > 15 ? ` …+${r.missingText.length - 15}` : ''}`);
  if (r.geometry.deviations.length) {
    L.push('', `## Elements off by more than ${r.geometry.tolerance}px (largest first)`, '| id | layer | Figma x,y,w,h | page x,y,w,h | off by |', '|---|---|---|---|---|');
    for (const d of r.geometry.deviations.slice(0, 40)) L.push(`| ${d.id} | ${d.type} "${String(d.name).slice(0, 40)}" | ${d.figma.join(', ')} | ${d.page.join(', ')} | ${d.err}px |`);
    if (r.geometry.deviations.length > 40) L.push(`…and ${r.geometry.deviations.length - 40} more`);
  }
  if (r.styles.deviations.length) {
    L.push('', '## Styles that differ from Figma', '| id | layer | property | Figma | page |', '|---|---|---|---|---|');
    let rows = 0;
    for (const s of r.styles.deviations) for (const [prop, fv, pv] of s.diffs) if (rows++ < 60) L.push(`| ${s.id} | ${s.type} "${String(s.name).slice(0, 40)}" | ${prop} | ${fv} | ${pv} |`);
    if (rows > 60) L.push(`…and ${rows - 60} more`);
    L.push('', UI_LIBRARY_NOTE);
  }
  const done = r.page.sizeOk && r.geometry.tagged > 0 && !r.geometry.deviations.length && !r.styles.deviations.length && !r.missingText.length && r.pixels.differingPct < 1;
  L.push('', done ? 'Result: matches the design.' : 'Result: fix the items above (use the exact values from get_frame / spec.json), then verify again.');
  return L.join('\n');
}
