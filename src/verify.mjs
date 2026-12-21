// Verify an implementation against the Figma design: geometry of every tagged element and a pixel
// comparison with the render from Figma's own geometry. Uses an installed Edge/Chrome (CHROME_PATH).
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { Converter, keyOf } from './convert.mjs';
import { relayout } from './layout.mjs';
import { gid, idOf } from './util.mjs';
import { nodeToSvg, svgToPng } from './render.mjs';
import { radii } from './svg.mjs';
import { weightOf } from './fonts.mjs';

export const UI_LIBRARY_NOTE = 'If an element comes from a UI library (MUI, Ant Design, Chakra, Mantine, Bootstrap, Vuetify, shadcn/ui…), a difference here usually means the library\'s default (radius, padding, shadow, border, color, typography) is winning over the design. The Figma value is the target: override it in the project\'s own code (theme overrides, the component\'s style props/classes, or a local wrapper component), never by editing node_modules or the library\'s files. Keep a list of every library default you overrode (component, property, library default → Figma value, file changed) and give it to the user when you finish.';

export const GLOBAL_STYLES_NOTE = 'The "set by" column is the rule the browser applied to the element. A rule from outside the code you wrote there (a global element rule for body, a, button, h1, :root or *, a reset, a new project\'s starter CSS, a UI library\'s class, a parent component\'s style, an inherited value) is overriding yours: fix it in the project\'s own code without changing other pages (give your rule what it needs to win, or set the value on your element). Remove a template\'s starter CSS only when nothing else uses it.';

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
  // a fill / stroke style's paints are the source of truth (the layer keeps a copy that can be stale)
  const fst = doc.styleRef?.(n.styleIdForFill), sst = doc.styleRef?.(n.styleIdForStrokeFill);
  const fills = visible(fst?.fillPaints?.length ? fst.fillPaints : n.fillPaints), strokes = visible(sst?.fillPaints?.length ? sst.fillPaints : n.strokePaints);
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
    // Figma rounds a relative line height to whole pixels
    else if (lh?.units === 'PERCENT' && lh.value !== 100) st.lineHeight = Math.round(n.fontSize * lh.value / 100);
    else if (lh?.units === 'RAW') st.lineHeight = Math.round(n.fontSize * lh.value);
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
/** The layers' name paths from the root ("Content#0/Icon#0"; #n tells same-named siblings apart). */
function namePaths(boxes) {
  const out = new Map(), count = new Map();
  for (const [id, b] of boxes) {
    if (!b.parent) { out.set(id, ''); continue; }
    const pp = out.get(b.parent); if (pp === undefined) continue;
    const k = `${b.parent}|${b.name}`, i = count.get(k) || 0; count.set(k, i + 1);
    out.set(id, `${pp}/${b.name}#${i}`);
  }
  return out;
}
/** The variant's boxes under the ids of the instance's layers with the same name path. */
function byInstanceIds(variant, instance) {
  const byPath = new Map([...namePaths(instance)].map(([id, p]) => [p, id]));
  const out = new Map();
  for (const [id, p] of namePaths(variant)) { const iid = byPath.get(p); if (iid) out.set(iid, variant.get(id)); }
  return out;
}

/**
 * A converter that draws one instance as if its variant were `variant`: what Figma shows when a prototype
 * changes the instance's variant. The instance keeps its own overrides (texts, images, swapped icons, a
 * resized axis); an axis it didn't resize takes the variant's size (a header that grows when its menu opens).
 */
// a component's layers by name path ("Content#1/Label#1"; #n tells same-named siblings apart), not entering instances
function layerPaths(doc, sym) {
  const byKey = new Map(), byPath = new Map();
  const walk = (n, p) => {
    const seen = {};
    for (const c of doc.children(n)) {
      seen[c.name] = (seen[c.name] || 0) + 1;
      const cp = `${p}/${c.name}#${seen[c.name]}`;
      byKey.set(keyOf(c), { c, p: cp }); byKey.set(idOf(c), { c, p: cp });
      byPath.set(cp, c);
      if (c.type !== 'INSTANCE') walk(c, cp);
    }
  };
  walk(sym, '');
  return { byKey, byPath };
}
const ONE = { m00: 1, m11: 1 };
const moved = (a, b) => { const p = a.transform || {}, q = b.transform || {}; return ['m00', 'm01', 'm10', 'm11'].some(k => Math.abs((p[k] ?? ONE[k] ?? 0) - (q[k] ?? ONE[k] ?? 0)) > 1e-3) || Math.abs((p.m02 || 0) - (q.m02 || 0)) > 0.5 || Math.abs((p.m12 || 0) - (q.m12 || 0)) > 0.5; };
const resized = (a, b) => Math.abs((a.size?.x || 0) - (b.size?.x || 0)) > 0.5 || Math.abs((a.size?.y || 0) - (b.size?.y || 0)) > 0.5;
const toGuid = k => { const [s, l] = k.split(':').map(Number); return { sessionID: s, localID: l }; };

/**
 * An instance's override records (its overrides, or the layout Figma computed for it) moved from the layers of
 * the variant it uses to the same layers (by name path) of another variant, as Figma carries overrides when the
 * variant changes. With layout: a layer the variant change itself moves or resizes takes the new variant's.
 */
// a field's value with Figma's defaults filled in (a field left out of the file has its default value), and a
// text by its characters, so the two variants' values compare as Figma sees them
const DEFAULTS = { visible: true, opacity: 1, stackMode: 'NONE', stackPrimarySizing: 'FIXED', stackCounterSizing: 'FIXED', stackPrimaryAlignItems: 'MIN', stackCounterAlignItems: 'MIN', textAutoResize: 'NONE', stackSpacing: 0, stackHorizontalPadding: 0, stackVerticalPadding: 0, stackPaddingRight: 0, stackPaddingBottom: 0, cornerRadius: 0, strokeWeight: 0 };
const norm = (k, x) => JSON.stringify(k === 'textData' ? x?.characters : x === undefined ? DEFAULTS[k] : x);
const same = (k, x, y) => norm(k, x) === norm(k, y);

// what of a record on layer a (old variant) still applies to its twin b (new variant). Overrides: Figma keeps
// one only where both variants have the same value (a hover colour replaces the instance's colour), and a
// value that only repeats a's isn't an override. Layout: a position or size the variant change alters is b's.
function keep(e, a, b, layout) {
  if (layout) {
    if (moved(a, b)) delete e.transform;
    if (resized(a, b)) {
      // a text the new variant draws at another size (a smaller font on hover): the instance's text, scaled alike
      if (b.type === 'TEXT' && e.size && a.size?.x > 0 && a.size?.y > 0) e.size = { x: e.size.x * b.size.x / a.size.x, y: e.size.y * b.size.y / a.size.y };
      else delete e.size;
    }
    return true;
  }
  for (const k of Object.keys(e)) if (k !== 'guidPath' && ((a[k] !== undefined && same(k, e[k], a[k])) || !same(k, a[k], b[k]))) delete e[k];
  return Object.keys(e).some(k => k !== 'guidPath');
}

export function remapOverrides(doc, from, to, records, layout = false) {
  if (!records?.length || !from || !to || from === to) return records;
  const A = layerPaths(doc, from), B = layerPaths(doc, to);
  const out = [];
  for (const o of records) {
    const g = o.guidPath?.guids;
    if (!g?.length) { out.push(o); continue; }
    if (gid(g[0]) === idOf(from)) {
      // the instance's own overrides: kept where both variants agree (sizing, a resize)
      const e = { ...o, guidPath: { ...o.guidPath, guids: [toGuid(idOf(to)), ...g.slice(1)] } };
      if (g.length > 1 || layout || keep(e, from, to, false)) out.push(e);
      continue;
    }
    const a = A.byKey.get(gid(g[0]));
    if (!a) { out.push(o); continue; }
    const b = B.byPath.get(a.p);
    if (!b) continue; // not in the other variant
    const e = { ...o, guidPath: { ...o.guidPath, guids: [toGuid(keyOf(b)), ...g.slice(1)] } };
    if (g.length > 1 || keep(e, a.c, b, layout)) out.push(e);
  }
  return out;
}

export function swappedConverter(doc, raw, variant) {
  const conv = new Converter(doc);
  const apply = conv.applyContext.bind(conv), enter = conv.enterInstance.bind(conv);
  let from = null, swapped = null, laid = null; // the instance with the new variant; the layout Figma gives it
  // the overrides outer instances make on this instance's layers, moved to the new variant's layers
  conv.enterInstance = (r, n, sym, c) => {
    if (r !== raw || !from || from === variant) return enter(r, n, sym, c);
    const A = layerPaths(doc, from), B = layerPaths(doc, variant);
    const levels = c.levels.map(l => {
      const base = [...l.prefix, keyOf(raw)].join('/') + '/';
      const map = new Map();
      for (const [k, o] of l.map) {
        if (!k.startsWith(base)) { map.set(k, o); continue; }
        const rest = k.slice(base.length).split('/');
        const a = A.byKey.get(rest[0]), b = a && B.byPath.get(a.p);
        if (!b) continue;
        const e = { ...o };
        if (rest.length > 1 || (keep(e, a.c, b, true) && keep(e, a.c, b, false))) map.set(base + [keyOf(b), ...rest.slice(1)].join('/'), e);
      }
      return { ...l, map };
    });
    // the new layout is the outermost level: it wins over every layout stored for the old variant
    if (laid) levels.unshift({ map: laid, prefix: [] });
    return enter(r, n, sym, { ...c, levels });
  };
  conv.applyContext = (r, c) => {
    if (r !== raw) return apply(r, c);
    if (swapped) return swapped;
    const n = apply(r, c);
    const cur = doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
    from = cur;
    const size = { ...n.size };
    for (const k of ['x', 'y']) if (cur?.size && variant.size && Math.abs((n.size?.[k] ?? 0) - cur.size[k]) < 0.5) size[k] = variant.size[k];
    // component property values belong to the set: an assignment made by the old variant's own property id
    // is made again by the set's id, which every variant maps to its own
    const setId = new Map((cur?.componentPropDefs || []).filter(d => d.parentPropDefId).map(d => [gid(d.id), d.parentPropDefId]));
    const assignments = (n.componentPropAssignments || []).map(a => (setId.has(gid(a.defID)) ? { ...a, defID: setId.get(gid(a.defID)) } : a));
    swapped = {
      ...n, overriddenSymbolID: variant.guid, size, componentPropAssignments: assignments,
      symbolData: { ...n.symbolData, symbolOverrides: remapOverrides(doc, cur, variant, n.symbolData?.symbolOverrides) },
      derivedSymbolData: remapOverrides(doc, cur, variant, n.derivedSymbolData, true),
    };
    // the instance's own fields that stay: those an override set (on the instance, or by an outer instance) where
    // both variants have the same value; the rest come from the new variant
    if (cur && cur !== variant) {
      // the instance's own overrides live in a record keyed by its variant (the instance node may not carry them)
      const rootRecs = (n.symbolData?.symbolOverrides || []).filter(o => o.guidPath?.guids?.length === 1 && gid(o.guidPath.guids[0]) === idOf(cur));
      const own = new Set([...(n._overridden || []), ...rootRecs.flatMap(o => Object.keys(o))]);
      const kept = new Set([...own].filter(k => k !== 'guidPath' && same(k, cur[k], variant[k])));
      for (const o of rootRecs) for (const k of Object.keys(o)) if (kept.has(k) && k !== 'size') swapped[k] = o[k];
      Object.defineProperty(swapped, '_overridden', { value: kept, enumerable: false });
    }
    if (cur && cur !== variant) {
      // Figma lays the instance out again with the new variant (its gap, padding, a label at another size):
      // the instance's layers, laid out by the variant's auto layout, kept by path under the instance
      const { root, cleanup } = conv.materialize(raw, c);
      try {
        const kidsOf = k => doc.deck.childrenMap.get(gid(k.guid)) || [];
        relayout(root, kidsOf);
        const pre = (c.idPrefix ? `${c.idPrefix};${keyOf(raw)}` : `I${idOf(raw)}`) + ';';
        laid = new Map();
        const walk = k => { for (const x of kidsOf(k)) { if (x._fid?.startsWith(pre)) laid.set([keyOf(raw), ...x._fid.slice(pre.length).split(';')].join('/'), { size: x.size, transform: x.transform }); walk(x); } };
        walk(root);
        swapped.size = { ...root.size };
      } finally { cleanup(); }
    }
    return swapped;
  };
  return conv;
}

function figmaBoxes(doc, node, ctx, conv = new Converter(doc)) {
  const { root, cleanup } = conv.materialize(node, ctx);
  const boxes = new Map();
  try {
    const walk = (n, ox, oy, rotated, inherited, parent) => {
      const modes = doc.modesFrom(n, inherited);
      const t = n.transform || {};
      const isRoot = n === root;
      const x = isRoot ? 0 : ox + (t.m02 || 0), y = isRoot ? 0 : oy + (t.m12 || 0);
      const rot = rotated || (!isRoot && (Math.abs(t.m01 || 0) > 1e-3 || Math.abs(t.m10 || 0) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0));
      boxes.set(n._fid, { x, y, w: n.size?.x || 0, h: n.size?.y || 0, type: n.type, name: n.name, rotated: rot, parent, instance: !!n._instance, hug: n.type === 'TEXT' && n.textAutoResize === 'WIDTH_AND_HEIGHT', text: n.type === 'TEXT' ? n.textData?.characters : undefined, font: n.type === 'TEXT' ? n.fontName?.family : undefined, style: figmaStyle(doc, n.type === 'TEXT' ? conv.wholeTextStyle(n) : n, modes, conv) });
      for (const c of doc.deck.getChildren(gid(n.guid))) walk(c, x, y, rot, modes, n._fid);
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
 * @param opts.base       project folder: the CSS files named in the report are given relative to it
 * @param opts.steps      actions run after load, before comparing, to reach the state the frame shows
 *                        (see runSteps): [{ action: 'click', selector: '#star' }, { action: 'hover', text: 'Save' }]
 */
export async function verifyImplementation(fig, ref, target, { selector, tolerance = 0.5, outDir, waitMs = 0, steps = [], base = process.cwd() } = {}) {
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
  // the page is opened at the size of the screen the frame is shown on (a section's or an overlay's screen);
  // the elements the call names (selector, steps) say which one when a part is used on several screens
  const named = [...(steps || []).map(s => s?.selector), selector].flatMap(s => [...String(s || '').matchAll(/data-figma-id=\\?["']?([^"'\\\]]+)/g)].map(m => m[1]));
  const screen = screenOf(fig.doc, named, node) || screenFor(fig.doc, node, ref);
  // pixels per CSS pixel in the pixel comparison: 1, except for a frame larger than MAX_COMPARE_PX (a board of
  // screens laid side by side), compared scaled down: at 1:1 its images alone take gigabytes
  const ps = Math.min(1, Math.max(0.01, Math.floor(100 * Math.sqrt(MAX_COMPARE_PX / (W * H))) / 100));
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  try {
    let vh = Math.max(H, 240);
    if (screen) {
      vh = Math.max(H, Math.min(Math.ceil(screen.size.y), 800), 240);
      if (W >= screen.size.x - 1 && H >= 480 && H < vh) vh = H; // a full-width, screen-tall state (a menu, a modal)
    }
    const page = await browser.newPage({ viewport: { width: Math.max(W, Math.ceil(screen?.size.x || 0), 320), height: vh }, deviceScaleFactor: ps });
    // what the page itself reports: errors in the console, requests that fail (fonts, images, styles)
    const errors = new Set(), failed = new Set();
    const firstLine = s => String(s).split(/\r?\n/)[0];
    page.on('pageerror', e => errors.add(firstLine(e.message)));
    page.on('console', m => { if (m.type() === 'error') errors.add(firstLine(m.text())); });
    page.on('requestfailed', q => failed.add(q.url()));
    page.on('response', q => { if (q.status() >= 400) failed.add(`${q.url()} (${q.status()})`); });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.evaluate(() => document.fonts?.ready);
    if (waitMs) await page.waitForTimeout(waitMs);
    const stepsRun = await runSteps(page, steps);
    const sel = selector || (frameId && await page.$(`[data-figma-id="${frameId}"]`) ? `[data-figma-id="${frameId}"]` : (frameId && await page.$(`[data-id="${frameId}"]`) ? `[data-id="${frameId}"]` : 'body > *'));
    const rootEl = await page.$(sel);
    if (!rootEl) throw new Error(`No element matches "${sel}" on ${url}`);
    const dom = await page.evaluate(({ s, fw, fh }) => {
      const root = document.querySelector(s); let rb = root.getBoundingClientRect();
      // a frame whose content spills out of the element (a menu positioned below its trigger): when the
      // element's box isn't the frame's size but the box around it and its visible content is, use that
      let union = null;
      if (Math.abs(rb.width - fw) > 1 || Math.abs(rb.height - fh) > 1) {
        let l = rb.left, t = rb.top, r = rb.right, b = rb.bottom;
        for (const e of root.querySelectorAll('*')) {
          const q = e.getBoundingClientRect(), c = getComputedStyle(e);
          if (q.width < 0.5 || q.height < 0.5 || c.visibility === 'hidden' || c.display === 'none' || +c.opacity === 0) continue;
          l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
        }
        if (Math.abs(r - l - fw) <= 1 && Math.abs(b - t - fh) <= 1) { union = { x: l + scrollX, y: t + scrollY, width: r - l, height: b - t }; rb = { left: l, top: t, width: r - l, height: b - t }; }
      }
      const px = (v, ref) => /%$/.test(v) ? parseFloat(v) * ref / 100 : parseFloat(v) || 0;
      // outer (non-inset, visible) shadows in a box-shadow list
      const outerShadow = v => v !== 'none' && v.split(/,(?![^(]*\))/).some(p => !/\binset\b/.test(p) && !/rgba\([^)]*,\s*0\)|transparent/.test(p));
      const tagged = [root, ...root.querySelectorAll('[data-figma-id], [data-id]')].filter(e => e.hasAttribute('data-figma-id') || e.hasAttribute('data-id'));
      const els = tagged.map((e, k) => {
        const b = e.getBoundingClientRect(), cs = getComputedStyle(e), m = Math.min(b.width, b.height);
        // the elements that draw this element's own text (not a tagged child's): a text looks the way they are
        // styled, whatever rule styles them (a global a / span / button rule, a library's class, inheritance)
        const own = new Map(), tw = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
        while (tw.nextNode()) {
          const t = tw.currentNode, n = t.textContent.replace(/\s+/g, '').length, p = t.parentElement;
          if (!n || !p || p.closest('[data-figma-id], [data-id]') !== e || !p.getClientRects().length || getComputedStyle(p).visibility === 'hidden') continue;
          own.set(p, (own.get(p) || 0) + n);
        }
        const paint = [...own].filter(([p]) => p !== e).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([p, chars], j) => {
          const c = getComputedStyle(p), mark = `${k}.${j}`;
          p.setAttribute('data-openfig-text', mark);
          return { mark, tag: p.tagName.toLowerCase(), chars, color: c.color, fontSize: parseFloat(c.fontSize), fontWeight: +c.fontWeight, lineHeight: c.lineHeight === 'normal' ? null : parseFloat(c.lineHeight), letterSpacing: c.letterSpacing === 'normal' ? 0 : parseFloat(c.letterSpacing) };
        });
        // an empty field shows its placeholder: that's the text Figma draws there
        const ph = /^(input|textarea)$/i.test(e.tagName) && !e.value && e.placeholder ? getComputedStyle(e, '::placeholder') : null;
        const style = {
          radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(v => Math.min(px(v.split(' ')[0], b.width), m / 2)),
          pill: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].map(v => m > 0 && px(v.split(' ')[0], b.width) >= m / 2 - 0.01),
          media: /^(img|svg|canvas|video|picture|object|iframe)$/i.test(e.tagName),
          background: cs.backgroundColor, backgroundImage: cs.backgroundImage !== 'none',
          border: Math.max(...['Top', 'Right', 'Bottom', 'Left'].map(k => cs[`border${k}Style`] === 'none' ? 0 : parseFloat(cs[`border${k}Width`]) || 0), cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth) || 0),
          insetShadow: /\binset\b/.test(cs.boxShadow), textStroke: parseFloat(cs.webkitTextStrokeWidth) || 0,
          shadow: outerShadow(cs.boxShadow) || /drop-shadow/.test(cs.filter) || (cs.textShadow !== 'none' && outerShadow(cs.textShadow)),
          opacity: +cs.opacity, color: (ph || cs).color, fontSize: parseFloat(cs.fontSize), fontWeight: +cs.fontWeight,
          lineHeight: cs.lineHeight === 'normal' ? null : parseFloat(cs.lineHeight), letterSpacing: cs.letterSpacing === 'normal' ? 0 : parseFloat(cs.letterSpacing),
        };
        return { id: e.getAttribute('data-figma-id') || e.getAttribute('data-id'), x: b.left - rb.left, y: b.top - rb.top, w: b.width, h: b.height, transformed: cs.transform !== 'none', style, paint, direct: own.has(e) };
      });
      const placeholders = [...root.querySelectorAll('input, textarea')].filter(e => !e.value && e.placeholder).map(e => e.placeholder);
      return { els, text: [root.innerText, ...placeholders].join(' '), w: rb.width, h: rb.height, union, rootId: root.getAttribute('data-figma-id') || root.getAttribute('data-id') };
    }, { s: sel, fw: node.size.x, fh: node.size.y });
    const shot = dom.union ? await page.screenshot({ clip: dom.union, fullPage: true }) : await rootEl.screenshot();
    // where the page draws each text (as the screenshot shows it), with its font and tag: a text in a font the
    // page lacks is drawn wider or narrower, its glyphs can leave the box
    const textRuns = await page.evaluate(({ s, union }) => {
      const root = document.querySelector(s); if (!root) return [];
      const o = union ? { left: union.x - scrollX, top: union.y - scrollY } : root.getBoundingClientRect();
      const out = [], w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const t = w.currentNode, el = t.parentElement;
        if (!t.textContent.trim() || !el) continue;
        const fam = getComputedStyle(el).fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, '').toLowerCase();
        const tag = el.closest('[data-figma-id], [data-id]');
        const r = document.createRange(); r.selectNodeContents(t);
        for (const q of r.getClientRects()) out.push({ fam, id: tag && (tag.getAttribute('data-figma-id') || tag.getAttribute('data-id')), x: q.left - o.left, y: q.top - o.top, w: q.width, h: q.height });
      }
      return out;
    }, { s: sel, union: dom.union }).catch(() => []);
    // geometry
    let expected = figmaBoxes(fig.doc, node, ctx), matchedOn = null, swapped = null;
    // a component variant (e.g. its hover state) checked on an instance of that component: the page carries
    // the instance's ids, so match the variant's layers to the instance's by their names
    if (node.type === 'SYMBOL' && dom.rootId && !expected.has(dom.rootId) && !dom.els.some(e => expected.has(e.id))) {
      try {
        const inst = fig.locate(dom.rootId);
        const sym = inst.node.type === 'INSTANCE' && fig.doc.node(gid(inst.node.overriddenSymbolID || inst.node.symbolData?.symbolID));
        const set = s => s && (fig.doc.componentSet(s) || s);
        if (sym && set(sym) === set(node)) {
          const conv = swappedConverter(fig.doc, inst.node, node);
          expected = byInstanceIds(figmaBoxes(fig.doc, inst.node, inst.ctx, conv), figmaBoxes(fig.doc, inst.node, inst.ctx));
          matchedOn = dom.rootId; swapped = { conv, inst };
        }
      } catch { /* not an instance id: compare as is */ }
    }
    const deviations = [], seen = new Set();
    let matched = 0, within = 0;
    for (const e of dom.els) {
      const b = expected.get(e.id);
      if (!b || b.rotated || e.transformed) continue;
      seen.add(e.id); matched++;
      // a zero-thickness line is drawn as thick as its stroke: compare its center line and length
      const sw = Math.max(b.style?.border || 0, 1) + 1;
      const err = b.h < 0.01 && e.h <= sw ? Math.max(Math.abs(e.x - b.x), Math.abs(e.y + e.h / 2 - b.y), Math.abs(e.w - b.w))
        : b.w < 0.01 && e.w <= sw ? Math.max(Math.abs(e.x + e.w / 2 - b.x), Math.abs(e.y - b.y), Math.abs(e.h - b.h))
          : Math.max(Math.abs(e.x - b.x), Math.abs(e.y - b.y), Math.abs(e.w - b.w), Math.abs(e.h - b.h));
      if (err <= tolerance) within++;
      else deviations.push({ id: e.id, name: b.name, type: b.type, err: +err.toFixed(2), figma: [b.x, b.y, b.w, b.h].map(v => +v.toFixed(2)), page: [e.x, e.y, e.w, e.h].map(v => +v.toFixed(2)) });
    }
    deviations.sort((a, b) => b.err - a.err);
    // Browsers measure text a little differently from Figma (fractions vs Figma's whole-pixel hug widths,
    // font versions): a hug-width text that differs only in width by a little, and boxes beside or around
    // it that differ only horizontally by no more than those texts, are text measuring, not layout errors
    const textDw = new Map();
    for (const d of deviations) {
      const b = expected.get(d.id); if (!b?.hug) continue;
      const [fx, fy, fw, fh] = d.figma, [px, py, pw, ph] = d.page, dw = pw - fw;
      if (Math.abs(dw) <= Math.max(2, fw * 0.02) && Math.abs(py - fy) <= tolerance && Math.abs(ph - fh) <= tolerance && Math.abs(px - fx) <= Math.abs(dw) + tolerance) textDw.set(d.id, Math.abs(dw));
    }
    const noise = new Set(textDw.keys());
    if (textDw.size) {
      // the text differences inside each layer's subtree
      const inside = new Map();
      for (const [id, dw] of textDw) for (let p = expected.get(id)?.parent; p; p = expected.get(p)?.parent) inside.set(p, (inside.get(p) || 0) + dw);
      for (const d of deviations) {
        if (noise.has(d.id)) continue;
        const b = expected.get(d.id), [fx, fy, fw, fh] = d.figma, [px, py, pw, ph] = d.page;
        if (Math.abs(py - fy) > tolerance || Math.abs(ph - fh) > tolerance) continue;
        // a row shifts by the texts before it: the texts in this layer and its three nearest ancestors (up to 6px)
        let most = inside.get(d.id) || 0;
        for (let p = b?.parent, k = 0; p && k < 3; p = expected.get(p)?.parent, k++) most = Math.max(most, inside.get(p) || 0);
        const allowance = Math.min(6, most) + tolerance;
        if (Math.abs(px - fx) <= allowance && Math.abs(pw - fw) <= allowance) noise.add(d.id);
      }
    }
    const textMeasuring = deviations.filter(d => noise.has(d.id));
    for (let i = deviations.length - 1; i >= 0; i--) if (noise.has(deviations[i].id)) deviations.splice(i, 1);
    // styles: what the browser computes vs what Figma has (catches UI-library defaults winning over the design)
    const styleDiffs = [];
    let styled = 0;
    for (const e of dom.els) {
      const b = expected.get(e.id);
      if (!b?.style) continue;
      styled++;
      let d = styleDiff(b.style, e.style, tolerance);
      // a text drawn by elements inside the tagged one: their computed style is what shows. The tagged element's
      // own text style counts only where it draws some of the text itself
      if (b.style.text && !b.style.mixed && e.paint?.length) {
        if (!e.direct) d = d.filter(x => !TEXT_PROPS.has(x[0]));
        for (const p of e.paint) for (const x of textStyleDiff(b.style, p, tolerance)) d.push([x[0], x[1], `${x[2]} (on the <${p.tag}> inside)`, `[data-openfig-text="${p.mark}"]`]);
      }
      if (d.length) styleDiffs.push({ id: e.id, name: b.name, type: b.type, diffs: d });
    }
    const vroot = swapped ? expected.get(matchedOn) : null;
    const FW = vroot?.w ?? node.size.x, FH = vroot?.h ?? node.size.y;
    const sizeOk = Math.abs(dom.w - FW) <= tolerance && Math.abs(dom.h - FH) <= tolerance;
    // text present
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const pageText = norm(dom.text);
    // texts entirely outside the frame are clipped away in Figma: nothing to show
    const inFrame = b => b.x < FW && b.y < FH && b.x + b.w > 0 && b.y + b.h > 0;
    const missingText = [...expected.values()].filter(b => b.type === 'TEXT' && b.text?.trim() && inFrame(b) && !pageText.includes(norm(b.text).slice(0, 60))).map(b => b.text.slice(0, 60));
    // the fonts the design's texts use, as the page has them: a family the page can't draw falls back
    const families = [...new Set([...expected.values()].filter(b => b.type === 'TEXT' && b.font).map(b => b.font))];
    const fontAvail = families.length ? await page.evaluate(fams => {
      const c = document.createElement('canvas').getContext('2d');
      const width = f => { c.font = `72px ${f}`; return c.measureText('mmmmmmmmmmlli WQ@#0 iI').width; };
      return Object.fromEntries(fams.map(f => [f, ['monospace', 'serif', 'sans-serif'].some(g => Math.abs(width(`"${f}", ${g}`) - width(g)) > 0.1)]));
    }, families) : {};
    const fontsMissing = families.filter(f => !fontAvail[f]);
    // pixels vs the render from Figma's geometry. Where the design is transparent (a frame without a fill,
    // an overlay) it shows what is behind it, as it does in the app: the design is laid over the page there.
    const design = PNG.sync.read(await svgToPng(swapped ? await nodeToSvg(fig.doc, swapped.inst.node, { ctx: swapped.inst.ctx, conv: swapped.conv }) : await nodeToSvg(fig.doc, node, { ctx }), { scale: ps }));
    const img = PNG.sync.read(shot);
    // a full screen is tens of MB per copy (1920x8000 RGBA: 61 MB): images are reused where they can be
    const fit = (im, w, h) => { const o = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = Math.min(im.width - 1, Math.floor(x * im.width / w)), sy = Math.min(im.height - 1, Math.floor(y * im.height / h)); const i = (sy * im.width + sx) * 4, j = (y * w + x) * 4, a = im.data[i + 3] / 255; for (let c = 0; c < 3; c++) o[j + c] = im.data[i + c] * a + 255 * (1 - a); o[j + 3] = 255; } return { data: o, width: w, height: h }; };
    // fit, in the image's own memory when it is already that size (nothing else reads its pixels after)
    const fitOwn = (im, w, h) => {
      if (im.width !== w || im.height !== h) return fit(im, w, h);
      const o = new Uint8ClampedArray(im.data.buffer, im.data.byteOffset, w * h * 4);
      for (let i = 0; i < o.length; i += 4) { const a = o[i + 3] / 255; for (let c = 0; c < 3; c++) o[i + c] = o[i + c] * a + 255 * (1 - a); o[i + 3] = 255; }
      return { data: o, width: w, height: h };
    };
    const B = fitOwn(img, design.width, design.height);
    let clear = 0;
    for (let i = 3; i < design.data.length; i += 4) if (design.data[i] < 250) clear++;
    // what the page shows behind the frame's element (hidden for a moment), for the design's transparent parts
    let back = null;
    if (clear > design.width * design.height * 0.02) {
      try {
        const clip = dom.union || await page.evaluate(q => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; }, sel);
        await page.evaluate(q => { const e = document.querySelector(q); e.setAttribute('data-openfig-vis', e.style.visibility || ''); e.style.visibility = 'hidden'; }, sel);
        back = fitOwn(PNG.sync.read(await page.screenshot({ clip, fullPage: true })), design.width, design.height);
        await page.evaluate(q => { const e = document.querySelector(q); e.style.visibility = e.getAttribute('data-openfig-vis'); e.removeAttribute('data-openfig-vis'); }, sel);
      } catch { back = null; }
    }
    // design.png keeps the design's transparency: encoded now, as the design is laid over the page in its memory
    const designPng = outDir ? PNG.sync.write(design) : null;
    const A = { data: new Uint8ClampedArray(design.data.buffer, design.data.byteOffset, design.width * design.height * 4), width: design.width, height: design.height };
    for (let i = 0; i < A.data.length; i += 4) {
      const a = A.data[i + 3] / 255;
      for (let c = 0; c < 3; c++) A.data[i + c] = A.data[i + c] * a + (back ? back.data[i + c] : 255) * (1 - a);
      A.data[i + 3] = 255;
    }
    back = null;
    // compared after a 3×3 blur: image resampling and anti-aliasing (a photo scaled by another filter) aren't differences
    const rowA = blurredRows(A), rowB = blurredRows(B);
    const diff = new PNG({ width: design.width, height: design.height });
    const mask = new Uint8Array(design.width * design.height);
    let bad = 0;
    for (let y = 0, i = 0, p = 0; y < design.height; y++) {
      const Ab = rowA(y), Bb = rowB(y);
      for (let q = 0; q < Ab.length; q += 3, i += 4, p++) {
        const d = Math.max(Math.abs(Ab[q] - Bb[q]), Math.abs(Ab[q + 1] - Bb[q + 1]), Math.abs(Ab[q + 2] - Bb[q + 2]));
        const g = (A.data[i] * 0.3 + A.data[i + 1] * 0.59 + A.data[i + 2] * 0.11) * 0.35 + 160;
        if (d > 24) { bad++; mask[p] = 1; diff.data[i] = 255; diff.data[i + 1] = 0; diff.data[i + 2] = 0; } else { diff.data[i] = diff.data[i + 1] = diff.data[i + 2] = g; }
        diff.data[i + 3] = 255;
      }
    }
    // texts in a font the page doesn't have can't match pixel for pixel: counted apart
    let fontPx = 0;
    if (fontsMissing.length) {
      const lost = new Set(fontsMissing);
      for (const b of expected.values()) {
        if (b.type !== 'TEXT' || !lost.has(b.font) || b.rotated) continue;
        const x0 = Math.max(0, Math.floor(b.x * ps - 2)), y0 = Math.max(0, Math.floor(b.y * ps - 2)), x1 = Math.min(design.width, Math.ceil((b.x + b.w) * ps + 2)), y1 = Math.min(design.height, Math.ceil((b.y + b.h) * ps + 2));
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = y * design.width + x; if (mask[p] === 1) { mask[p] = 2; fontPx++; } }
      }
      // and where the page draws them
      const ids = new Set([...expected].filter(([, b]) => b.type === 'TEXT' && lost.has(b.font)).map(([id]) => id));
      const fams = new Set(fontsMissing.map(f => f.toLowerCase()));
      const rects = textRuns.filter(t => fams.has(t.fam) || ids.has(t.id)).map(t => [t.x, t.y, t.w, t.h]);
      const k = design.width * ps / img.width; // the page's CSS pixels -> the design image's
      for (const [x, y, w, h] of rects) {
        const x0 = Math.max(0, Math.floor(x * k - 2)), y0 = Math.max(0, Math.floor(y * k - 2)), x1 = Math.min(design.width, Math.ceil((x + w) * k + 2)), y1 = Math.min(design.height, Math.ceil((y + h) * k + 2));
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const p = yy * design.width + xx; if (mask[p] === 1) { mask[p] = 2; fontPx++; } }
      }
    }
    const s = Math.min(1, 800 / Math.max(design.width, design.height)), sw = Math.max(8, Math.round(design.width * s)), sh = Math.max(8, Math.round(design.height * s));
    const similarity = +ssim(fit(A, sw, sh), fit(B, sw, sh)).mssim.toFixed(4);
    // where the differences are, by layer, and which layers verification could check but nobody tagged
    const rootId = [...expected].find(([, b]) => !b.parent)?.[0];
    const taggedIds = new Set(dom.els.map(e => e.id).filter(id => expected.has(id)));
    const regions = diffRegions(mask, design.width, design.height, expected, { tagged: taggedIds, fontsMissing: new Set(fontsMissing), scale: ps });
    const coverage = matchedOn ? null : coverageOf(checkableLayers(expected, rootId, W, H), taggedIds, expected, rootId);
    const unknownTags = [...new Set(dom.els.filter(e => e.id && !expected.has(e.id) && e.id !== dom.rootId).map(e => e.id))];
    const files = {};
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(files.page = join(outDir, 'implementation.png'), shot);
      writeFileSync(files.design = join(outDir, "design.png"), designPng);
      writeFileSync(files.diff = join(outDir, 'diff.png'), PNG.sync.write(diff));
    }
    const tagged = dom.els.filter(e => expected.has(e.id)).length;
    if (styleDiffs.length) await explainStyles(page, styleDiffs, { base });
    const pageInfo = await page.evaluate(() => ({
      broken: [...document.images].filter(i => i.complete && !i.naturalWidth && i.getAttribute('src')).map(i => i.getAttribute('src')),
      sideways: document.documentElement.scrollWidth > innerWidth + 1 ? document.documentElement.scrollWidth : null,
    }));
    const problems = { errors: [...errors].slice(0, 10), failed: [...failed].map(u => u.replace(/^file:\/\/\/?/, '')).slice(0, 10), broken: [...new Set(pageInfo.broken)].slice(0, 10), sideways: pageInfo.sideways };
    const scrolling = stepsRun.length ? null : await checkScrolling(page, fig.doc, node, sel);
    return {
      scrolling,
      problems,
      url, selector: sel, steps: stepsRun, matchedOn, frame: { id: frameId || ref, name: node.name, size: [FW, FH] }, page: { size: [+dom.w.toFixed(2), +dom.h.toFixed(2)], sizeOk },
      geometry: { tagged, compared: matched, withinTolerance: within, tolerance, deviations, textMeasuring },
      styles: { compared: styled, deviations: styleDiffs },
      missingText, pixels: { similarity, differingPct: +(100 * bad / (design.width * design.height)).toFixed(2), fontPct: +(100 * fontPx / (design.width * design.height)).toFixed(2), transparentPct: +(100 * clear / (design.width * design.height)).toFixed(1), regions, ...(ps < 1 && { scale: ps }) }, files,
      fonts: { missing: fontsMissing }, coverage, unknownTags,
    };
  } finally { await browser.close(); }
}

/**
 * Layers Figma keeps in place while the screen scrolls (fixed) or that stick at its top once reached (sticky),
 * checked on the page: the window is scrolled and each tagged one must stay (fixed) or hold at the top
 * (sticky). A sticky header inside an element with overflow hidden or auto scrolls away: that is found here.
 */
async function checkScrolling(page, doc, node, sel) {
  const marked = [];
  const walk = n => { for (const c of doc.children(n)) { if (c.visible === false) continue; if (c.scrollBehavior === 'STICKY_SCROLLS' || c.scrollBehavior === 'FIXED_WHEN_CHILD_OF_SCROLLING_FRAME') marked.push({ id: idOf(c), name: c.name, kind: c.scrollBehavior === 'STICKY_SCROLLS' ? 'sticky' : 'fixed' }); if (c.type !== 'INSTANCE') walk(c); } };
  walk(node);
  if (!marked.length) return null;
  // the check runs in a window of a browser's height: a frame-tall window has nothing to scroll
  const vp = page.viewportSize();
  if (vp && vp.height > 900) { await page.setViewportSize({ width: vp.width, height: 900 }); await page.waitForTimeout(100); }
  const r = await page.evaluate(async ({ marked, sel }) => {
    const find = id => document.querySelector(`[data-figma-id="${id}"], [data-id="${id}"]`);
    const on = marked.filter(m => find(m.id));
    const room = document.documentElement.scrollHeight - innerHeight;
    if (!on.length || room < 100) return { on: on.length, room };
    const root = document.querySelector(sel), top0 = root ? root.getBoundingClientRect().top : 0;
    const before = on.map(m => find(m.id).getBoundingClientRect().top - top0);
    const by = Math.min(1000, room);
    scrollTo(0, scrollY + by);
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    await new Promise(res => setTimeout(res, 150));
    const moved = scrollY;
    const after = on.map(m => find(m.id).getBoundingClientRect().top);
    scrollTo(0, 0);
    return { on: on.length, room, by: moved, items: on.map((m, i) => ({ ...m, before: Math.round(before[i]), after: Math.round(after[i]) })) };
  }, { marked, sel }).catch(() => null);
  if (!r?.items) return { marked: marked.length, tagged: r?.on || 0, scrolled: 0 };
  // fixed: where it was; sticky: where it was until it reaches the top, then at the top
  const failed = r.items.filter(m => { const want = m.kind === 'fixed' ? m.before : Math.max(0, m.before - r.by); return Math.abs(m.after - want) > 2; })
    .map(m => ({ ...m, expected: m.kind === 'fixed' ? m.before : Math.max(0, m.before - r.by) }));
  return { marked: marked.length, tagged: r.items.length, scrolled: r.by, failed };
}

/**
 * The screen a node is shown on, for the browser's viewport: the top-level frame it is part of, the screen
 * that opens it as an overlay, or, for a component variant (a state), a screen that uses the component.
 * Null when the node is a screen itself (or nothing better is found).
 */
/** The screen the first of these elements (Figma ids, instance paths too) is on, through components using it. */
export function screenOf(doc, ids, self) {
  for (const id of ids) {
    const m = String(id).match(/^I?(\d+:\d+)/);
    const n = m && doc.node(m[1]);
    if (!n) continue;
    const s = screenFor(doc, n, idOf(n));
    if (s && s !== self) return s;
    // a layer inside a component: the screens that use the component
    let c = n;
    while (c && c.type !== 'SYMBOL' && c.type !== 'CANVAS') c = doc.parent(c);
    const viaComponent = c?.type === 'SYMBOL' ? screenFor(doc, c, idOf(c)) : null;
    if (viaComponent && viaComponent !== self) return viaComponent;
  }
  return null;
}

export function screenFor(doc, node, ref) {
  const topFrame = n => {
    let c = n, best = null;
    while (c && c.type !== 'CANVAS') { const p = doc.parent(c); if (c.type !== 'SECTION' && (!p || p.type === 'CANVAS' || p.type === 'SECTION')) best = c; c = p; }
    return best;
  };
  const isScreen = n => n && n.type === 'FRAME' && !n.isStateGroup && !doc.isInternal(n);
  const m = typeof ref === 'string' && ref.trim().match(/^I(\d+:\d+);/);
  const base = m ? doc.node(m[1]) || node : node;
  const top = topFrame(base);
  if (top && top !== node && isScreen(top)) return top;
  if (top !== node && !(node.type === 'SYMBOL' || doc.componentSet(node))) return null;
  // an overlay: the screen whose layer opens it
  const id = gid(node.guid);
  for (const n of doc.nodes) {
    for (const it of n.prototypeInteractions || []) for (const a of it.actions || []) {
      if (gid(a.transitionNodeID) !== id || !['OVERLAY', 'SWAP'].includes(a.navigationType)) continue;
      const t = topFrame(n);
      if (isScreen(t) && t !== node) return t;
    }
  }
  // a component variant: a screen with an instance of the component
  const set = node.type === 'SYMBOL' ? (doc.componentSet(node) || node) : node.isStateGroup ? node : null;
  if (set) {
    let syms = new Set(set.isStateGroup ? doc.children(set).map(c => gid(c.guid)) : [gid(set.guid)]);
    const seen = new Set(syms);
    for (let depth = 0; depth < 4 && syms.size; depth++) {
      const next = new Set();
      for (const n of doc.nodes) {
        if (n.type !== 'INSTANCE' || !syms.has(gid(n.symbolData?.symbolID))) continue;
        const t = topFrame(n);
        if (isScreen(t)) return t;
        let c = doc.parent(n);
        while (c && c.type !== 'SYMBOL' && c.type !== 'CANVAS') c = doc.parent(c);
        if (c?.type !== 'SYMBOL') continue;
        const cs = doc.componentSet(c);
        for (const s of cs ? doc.children(cs) : [c]) { const k = gid(s.guid); if (!seen.has(k)) { seen.add(k); next.add(k); } }
      }
      syms = next;
    }
  }
  return null;
}

/** The most pixels a verification compares at 1:1 (a 1920x8000 screen is 15.4 million). */
export const MAX_COMPARE_PX = 16_000_000;

/**
 * 3×3 box blur of an RGBA image's colors (Float32 RGB), a row at a time: returns row(y), called for y = 0, 1, 2, …
 * in order, which gives row y blurred. Holds three rows, not a blurred copy of the image.
 */
function blurredRows({ width: w, height: h, data }) {
  const rows = [0, 1, 2].map(() => new Float32Array(w * 3)), out = new Float32Array(w * 3);
  let done = -1; // the last row blurred horizontally (kept in rows[y % 3])
  const across = (y, t) => {
    for (let x = 0; x < w; x++) {
      const x0 = x > 0 ? x - 1 : 0, x1 = x < w - 1 ? x + 1 : w - 1, n = x1 - x0 + 1, o = x * 3;
      for (let c = 0; c < 3; c++) { let s = 0; for (let k = x0; k <= x1; k++) s += data[(y * w + k) * 4 + c]; t[o + c] = s / n; }
    }
  };
  return y => {
    const y0 = y > 0 ? y - 1 : 0, y1 = y < h - 1 ? y + 1 : h - 1, n = y1 - y0 + 1;
    while (done < y1) { done++; across(done, rows[done % 3]); }
    for (let x = 0; x < w; x++) { const o = x * 3; for (let c = 0; c < 3; c++) { let s = 0; for (let k = y0; k <= y1; k++) s += rows[k % 3][o + c]; out[o + c] = s / n; } }
    return out;
  };
}

const SHAPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'ELLIPSE', 'STAR', 'LINE', 'REGULAR_POLYGON', 'RECTANGLE', 'ROUNDED_RECTANGLE']);
const painted = b => (b.style?.background && b.style.background !== 'none') || b.style?.border || b.style?.shadow;

/**
 * The layers verification can check, by kind: every text, the frame's sections (its direct children) and
 * every painted box (fill, border or shadow) that isn't a part of an icon or an illustration.
 */
export function checkableLayers(boxes, rootId, W, H) {
  const kids = new Map();
  for (const [id, b] of boxes) if (b.parent) { if (!kids.has(b.parent)) kids.set(b.parent, []); kids.get(b.parent).push(id); }
  const memo = new Map();
  // [has a text, only shapes] for a layer's subtree
  const sub = id => {
    if (memo.has(id)) return memo.get(id);
    const b = boxes.get(id), ch = kids.get(id) || [];
    let text = b.type === 'TEXT' && !!b.text?.trim(), shapes = ch.length ? b.type !== 'TEXT' : SHAPES.has(b.type);
    for (const k of ch) { const [t, s] = sub(k); text = text || t; shapes = shapes && s; }
    const r = [text, shapes]; memo.set(id, r); return r;
  };
  // an icon or an illustration: shapes only, or small without text
  const graphic = id => { const b = boxes.get(id), [t, s] = sub(id); return !t && b.type !== 'TEXT' && ((kids.get(id)?.length && s) || (b.w <= 64 && b.h <= 64)); };
  const inFrame = b => b.w > 0 && b.h > 0 && b.x < W && b.y < H && b.x + b.w > 0 && b.y + b.h > 0;
  const out = { texts: [], sections: [], boxes: [] };
  const walk = (id, inGraphic) => {
    const b = boxes.get(id);
    if (!b) return;
    if (id !== rootId && inFrame(b)) {
      if (b.type === 'TEXT') { if (b.text?.trim() && !inGraphic) out.texts.push(id); }
      else if (b.parent === rootId) out.sections.push(id);
      else if (!inGraphic && painted(b) && b.w >= 2 && b.h >= 2) out.boxes.push(id);
    }
    const g = inGraphic || (id !== rootId && graphic(id));
    for (const k of kids.get(id) || []) walk(k, g);
  };
  walk(rootId, false);
  return out;
}

/**
 * Tagged, or drawn by a tagged element: a wrapper with the same box as its tagged parent or child (a group
 * around one panel) is one element on the page, which carries one of the two ids.
 */
export function coverageOf(layers, tagged, boxes, rootId) {
  const same = (a, b) => a && b && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.w - b.w) <= 1 && Math.abs(a.h - b.h) <= 1;
  const kids = new Map();
  for (const [id, b] of boxes) if (b.parent) { if (!kids.has(b.parent)) kids.set(b.parent, []); kids.get(b.parent).push(id); }
  const down = id => (kids.get(id) || []).some(k => same(boxes.get(k), boxes.get(id)) && (tagged.has(k) || down(k)));
  const covered = id => {
    if (tagged.has(id)) return true;
    for (let c = id, p = boxes.get(id)?.parent; p && same(boxes.get(p), boxes.get(c)); c = p, p = boxes.get(p)?.parent) if (tagged.has(p) || p === rootId) return true;
    return boxes.get(id)?.type !== 'TEXT' && down(id);
  };
  const part = ids => ({ total: ids.length, tagged: ids.filter(covered).length, untagged: ids.filter(id => !covered(id)).map(id => ({ id, name: boxes.get(id).name, type: boxes.get(id).type, text: boxes.get(id).text })) });
  return { texts: part(layers.texts), sections: part(layers.sections), boxes: part(layers.boxes) };
}

/**
 * Where the differing pixels are: connected regions of the diff (on an 8px grid), largest first, each named
 * by the smallest layer that contains it. mask: 1 = differs, 2 = differs inside a text whose font is missing.
 */
export function diffRegions(mask, w, h, boxes, { tagged = new Set(), fontsMissing = new Set(), cell = 8, max = 8, scale = 1 } = {}) {
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const cnt = new Uint32Array(gw * gh), font = new Uint32Array(gw * gh);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const m = mask[y * w + x]; if (m) { const k = ((y / cell) | 0) * gw + ((x / cell) | 0); cnt[k]++; if (m === 2) font[k]++; } }
  const bad = cnt.map(c => (c >= cell * cell * 0.08 ? 1 : 0));
  const seen = new Uint8Array(gw * gh), regions = [];
  for (let i = 0; i < bad.length; i++) {
    if (!bad[i] || seen[i]) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, px = 0, fpx = 0;
    const stack = [i]; seen[i] = 1;
    while (stack.length) {
      const j = stack.pop(), gx = j % gw, gy = (j / gw) | 0;
      px += cnt[j]; fpx += font[j];
      if (gx < x0) x0 = gx; if (gy < y0) y0 = gy; if (gx > x1) x1 = gx; if (gy > y1) y1 = gy;
      for (const [nx, ny] of [[gx + 1, gy], [gx - 1, gy], [gx, gy + 1], [gx, gy - 1]]) {
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const k = ny * gw + nx; if (bad[k] && !seen[k]) { seen[k] = 1; stack.push(k); }
      }
    }
    if (px < 24) continue;
    regions.push({ x: x0 * cell, y: y0 * cell, w: Math.min(w, (x1 + 1) * cell) - x0 * cell, h: Math.min(h, (y1 + 1) * cell) - y0 * cell, px, fontOnly: fpx >= px * 0.9 });
  }
  regions.sort((a, b) => (a.fontOnly - b.fontOnly) || b.px - a.px);
  // a mask of a scaled-down comparison: regions in the frame's pixels, like the layers
  if (scale !== 1) for (const r of regions) { r.x = Math.round(r.x / scale); r.y = Math.round(r.y / scale); r.w = Math.round(r.w / scale); r.h = Math.round(r.h / scale); r.px = Math.round(r.px / scale / scale); }
  const list = [...boxes].filter(([, b]) => !b.rotated && b.w > 0 && b.h > 0);
  for (const r of regions.slice(0, max)) {
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const contains = b => b.x <= r.x + 2 && b.y <= r.y + 2 && b.x + b.w >= r.x + r.w - 2 && b.y + b.h >= r.y + r.h - 2;
    const around = b => b.x <= cx && b.y <= cy && b.x + b.w >= cx && b.y + b.h >= cy;
    let best = null;
    for (const [id, b] of list) if (contains(b) && (!best || b.w * b.h < best[1].w * best[1].h)) best = [id, b];
    if (!best) for (const [id, b] of list) if (around(b) && (!best || b.w * b.h < best[1].w * best[1].h)) best = [id, b];
    if (best) { const [id, b] = best; r.layer = { id, name: b.name, type: b.type, text: b.text, tagged: tagged.has(id), font: b.font, fontMissing: fontsMissing.has(b.font) }; }
  }
  return regions.slice(0, max);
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
  if (f.text && !f.mixed) out.push(...textStyleDiff(f, p, tolerance));
  return out;
}

const TEXT_PROPS = new Set(['color', 'font-size', 'font-weight', 'line-height', 'letter-spacing']);
/** [property, Figma value, page value] for the text style (color and typography) the page draws differently. */
export function textStyleDiff(f, p, tolerance = 0.5) {
  const out = [];
  const num = (k, fv, pv) => { if (fv != null && pv != null && Math.abs(fv - pv) > tolerance) out.push([k, `${+fv.toFixed(2)}px`, `${+pv.toFixed(2)}px`]); };
  const pc = parseColor(p.color);
  if (f.color && !sameColor(f.color, pc)) out.push(['color', fmtColor(f.color), fmtColor(pc)]);
  num('font-size', f.fontSize, p.fontSize);
  if (f.fontWeight && p.fontWeight && Math.abs(f.fontWeight - p.fontWeight) >= 100) out.push(['font-weight', String(f.fontWeight), String(p.fontWeight)]);
  if (f.lineHeight != null) num('line-height', f.lineHeight, p.lineHeight);
  // letter spacing adds up along the line: compare it closely
  if (f.letterSpacing != null && p.letterSpacing != null && Math.abs(f.letterSpacing - p.letterSpacing) > 0.05) out.push(['letter-spacing', `${+f.letterSpacing.toFixed(2)}px`, `${+p.letterSpacing.toFixed(2)}px`]);
  return out;
}

// the CSS properties (longhands and the shorthands that set them) behind each compared style
const CSS_SOURCES = {
  'border-radius': ['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  background: ['background', 'background-color'],
  border: ['border', 'border-width', 'border-style', ...['top', 'right', 'bottom', 'left'].flatMap(s => [`border-${s}`, `border-${s}-width`, `border-${s}-style`]), 'outline', 'outline-width', 'outline-style'],
  shadow: ['box-shadow', 'filter', 'text-shadow'],
  opacity: ['opacity'],
  color: ['color'],
  'font-size': ['font-size', 'font'],
  'font-weight': ['font-weight', 'font'],
  'line-height': ['line-height', 'font'],
  'letter-spacing': ['letter-spacing'],
  'text stroke': ['-webkit-text-stroke', '-webkit-text-stroke-width'],
};
const INHERITED = new Set(['color', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text stroke']);

/**
 * The CSS rule each differing value comes from, as the browser's cascade picked it: the element's own rules and
 * style attribute, then, for an inherited property, its ancestors'. A global rule, a reset or a library's class
 * that overrides the code shows by name and file. Added to each diff as its 5th entry; Chromium's DevTools
 * protocol only (the check stands without it).
 */
async function explainStyles(page, list, { base, max = 60 } = {}) {
  let cdp;
  try { cdp = await page.context().newCDPSession(page); } catch { return; }
  try {
    const sheets = new Map(), owners = new Map(), matched = new Map();
    cdp.on('CSS.styleSheetAdded', e => sheets.set(e.header.styleSheetId, e.header));
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const short = s => {
      let p = String(s).split(/[?#]/)[0];
      if (/^file:/i.test(p)) { try { p = decodeURIComponent(new URL(p).pathname).replace(/^\/([a-zA-Z]:)/, '$1'); } catch { /* keep it */ } }
      else p = p.replace(/^[a-z]+:\/\/[^/]+\//i, '');
      const b = String(base || '').replace(/\\/g, '/').replace(/\/$/, '') + '/';
      const q = p.replace(/\\/g, '/');
      return b.length > 1 && q.toLowerCase().startsWith(b.toLowerCase()) ? q.slice(b.length) : q;
    };
    const where = async rule => {
      if (rule.origin === 'user-agent') return "the browser's default style";
      const h = sheets.get(rule.styleSheetId);
      if (!h) return '';
      let file = h.sourceURL && !h.isInline ? short(h.sourceURL) : '';
      // a <style> a dev server or a CSS-in-JS library put in the page: its element says which file or library
      if (!file && h.ownerNode) {
        if (!owners.has(h.ownerNode)) {
          const { node } = await cdp.send('DOM.describeNode', { backendNodeId: h.ownerNode }).catch(() => ({}));
          const at = {}; for (let i = 0; i < (node?.attributes || []).length; i += 2) at[node.attributes[i]] = node.attributes[i + 1];
          owners.set(h.ownerNode, at);
        }
        const at = owners.get(h.ownerNode);
        file = at['data-vite-dev-id'] ? short(at['data-vite-dev-id']) : at['data-emotion'] != null ? 'a CSS-in-JS style (emotion)' : at['data-styled'] != null ? 'a CSS-in-JS style (styled-components)' : h.isInline ? `a <style> in ${short(h.sourceURL) || 'the page'}` : '';
      }
      const line = rule.style?.range ? rule.style.range.startLine + 1 + (h.isInline ? h.startLine || 0 : 0) : null;
      return file && line && !/^a /.test(file) ? `${file}:${line}` : file;
    };
    const winner = (styles, names) => {
      let win = null, imp = null;
      for (const st of styles) for (const p of st.style?.cssProperties || []) {
        if (!names.includes(p.name) || p.disabled || p.parsedOk === false || p.implicit) continue;
        if (p.important) imp = { ...st, p }; else win = { ...st, p };
      }
      return imp || win;
    };
    const styles = m => [...(m.matchedCSSRules || []).map(r => ({ rule: r.rule, style: r.rule.style })), ...(m.inlineStyle ? [{ inline: true, style: m.inlineStyle }] : [])];
    const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    let n = 0;
    for (const s of list) for (const d of s.diffs) {
      if (n >= max) return;
      const names = CSS_SOURCES[d[0]];
      if (!names) continue;
      const sel = d[3] || `[data-figma-id="${s.id}"], [data-id="${s.id}"]`;
      if (!matched.has(sel)) {
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel }).catch(() => ({}));
        matched.set(sel, nodeId ? await cdp.send('CSS.getMatchedStylesForNode', { nodeId }).catch(() => null) : null);
      }
      const m = matched.get(sel);
      if (!m) continue;
      n++;
      let w = winner(styles(m), names), inherited = false;
      if (!w && INHERITED.has(d[0])) for (const a of m.inherited || []) { w = winner(styles(a), names); if (w) { inherited = true; break; } }
      if (!w) { d[4] = 'no rule sets it (the initial value)'; continue; }
      const decl = `${w.p.name}: ${cut(String(w.p.value), 50)}${w.p.important ? ' !important' : ''}`;
      const rule = w.inline ? `style="${decl}"` : `${cut(w.rule.selectorList?.text || '?', 60)} { ${decl} }`;
      const at = w.inline ? (inherited ? "an ancestor's style attribute" : '') : await where(w.rule);
      d[4] = `${inherited ? 'inherited from ' : ''}\`${rule.replace(/\|/g, '\\|')}\`${at ? ` — ${at.replace(/\|/g, '\\|')}` : ''}`;
    }
  } catch { /* the explanation is extra: the check stands without it */ }
  finally { await cdp.detach().catch(() => { }); }
}

/** Whether the check passed, and what is left when it didn't. */
export function verdict(r) {
  const reasons = [], cov = r.coverage, pr = r.problems || {};
  const own = +(r.pixels.differingPct - (r.pixels.fontPct || 0)).toFixed(2);
  if (!r.page.sizeOk) reasons.push('the frame size');
  if (r.geometry.deviations.length) reasons.push(`${r.geometry.deviations.length} element${r.geometry.deviations.length > 1 ? 's' : ''} off`);
  if (r.styles.deviations.length) reasons.push(`${r.styles.deviations.length} element${r.styles.deviations.length > 1 ? 's' : ''} styled differently`);
  if (r.missingText.length) reasons.push(`${r.missingText.length} text${r.missingText.length > 1 ? 's' : ''} missing`);
  if ((pr.broken || []).length || (pr.failed || []).length || (pr.errors || []).length || pr.sideways) reasons.push('page problems');
  if (own >= 1) reasons.push(`${own}% of the pixels differ (outside texts in fallback fonts)`);
  if (r.scrolling?.failed?.length) reasons.push(`${r.scrolling.failed.length} sticky / fixed element${r.scrolling.failed.length > 1 ? 's' : ''} scroll${r.scrolling.failed.length > 1 ? '' : 's'} away`);
  if (!r.geometry.tagged) reasons.push('nothing tagged');
  else if (cov && (cov.texts.untagged.length || cov.sections.untagged.length)) reasons.push(`${cov.texts.untagged.length + cov.sections.untagged.length} texts / sections not tagged, so not checked`);
  return { done: !reasons.length, reasons, own };
}

/** Human/agent-readable report. */
export function verifyReport(r, { full = false } = {}) {
  const cap = n => (full ? Infinity : n);
  const more = n => `…and ${n} more${r.files?.report ? ` (all of them: ${r.files.report})` : ''}`;
  const L = [`# Verification of "${r.frame.name}" (${r.frame.id}) against ${r.url}`, ''];
  if (r.steps?.length) L.push(`- Compared after: ${r.steps.join(' → ')}`);
  if (r.matchedOn) L.push(`- The component variant's layers were matched by name to the instance ${r.matchedOn} on the page`);
  L.push(`- Frame size: Figma ${r.frame.size.map(v => +v.toFixed(2)).join('×')}, page ${r.page.size.join('×')} ${r.page.sizeOk ? '✓' : '✗'}`);
  const cov = r.coverage;
  const fmtPart = p => `${p.tagged}/${p.total}`;
  if (cov) {
    const total = cov.texts.total + cov.sections.total + cov.boxes.total, tagged = cov.texts.tagged + cov.sections.tagged + cov.boxes.tagged;
    L.push(`- Checked: ${tagged} of the ${total} layers there are to check (texts ${fmtPart(cov.texts)}, sections ${fmtPart(cov.sections)}, painted boxes ${fmtPart(cov.boxes)}). Only elements tagged data-figma-id are compared: an untagged layer is not checked at all.`);
  } else L.push(`- Elements tagged with data-figma-id: ${r.geometry.tagged}${r.geometry.tagged ? '' : ' — tag your elements with the Figma ids (data-figma-id="…", see spec.json / data-id in the export) so they can be checked'}`);
  if (r.unknownTags?.length) L.push(`- ${r.unknownTags.length} tagged id${r.unknownTags.length > 1 ? 's are' : ' is'} not a layer of this frame: ${r.unknownTags.slice(0, cap(8)).join(', ')}${r.unknownTags.length > cap(8) ? ' …' : ''} (a typo, or a layer of another frame or state: verify that one with its own id)`);
  L.push(`- Geometry: ${r.geometry.withinTolerance}/${r.geometry.compared} within ${r.geometry.tolerance}px of Figma${r.geometry.textMeasuring?.length ? `; ${r.geometry.textMeasuring.length} more differ only by how the browser measures text (hug-width texts up to 2px, and the boxes beside / around them by no more than that: expected with real fonts, nothing to fix${r.files?.report ? `, listed in ${r.files.report}` : ''})` : ''}`);
  L.push(`- Styles: ${r.styles.compared - r.styles.deviations.length}/${r.styles.compared} tagged elements render with Figma's radius, background, border, shadow, opacity and text style`);
  const px = r.pixels, own = +(px.differingPct - (px.fontPct || 0)).toFixed(2);
  L.push(`- Pixels vs the design: similarity ${px.similarity} (1 = identical), ${px.differingPct}% of pixels differ visibly${px.fontPct ? ` (${px.fontPct}% inside texts drawn in a fallback font, ${own}% elsewhere)` : ''}${r.files.diff ? ` — diff image: ${r.files.diff} (red = different)` : ''}${px.transparentPct >= 5 ? `. ${px.transparentPct}% of the frame is transparent in the design: there the page behind it counts` : ''}${px.scale ? `. Compared at ${px.scale}× (a frame this large is compared scaled down): differences under ${Math.ceil(2 / px.scale)}px can be missed, verify each screen in it for those` : ''}`);
  if (r.fonts?.missing?.length) L.push(`- Fonts the page doesn't have (its texts are drawn in a fallback font): ${r.fonts.missing.join(', ')}. If the export has the files (assets/fonts, fonts.css), load them with @font-face; if not, they are missing on this machine: tell the user.`);
  if (r.missingText.length) L.push(`- Text missing from the page: ${r.missingText.slice(0, cap(15)).map(t => `"${t}"`).join(', ')}${r.missingText.length > cap(15) ? ` …+${r.missingText.length - 15}` : ''}`);
  const pr = r.problems || {};
  const pageProblems = [
    ...(pr.broken || []).map(u => `broken image: ${u}`), ...(pr.failed || []).map(u => `failed request: ${u}`),
    ...(pr.errors || []).map(e => `console error: ${e}`), ...(pr.sideways ? [`the page scrolls sideways (${pr.sideways}px wide content)`] : []),
  ];
  if (pageProblems.length) L.push('', '## Page problems', ...pageProblems.map(x => `- ${x}`));
  const sc = r.scrolling;
  if (sc?.failed?.length) {
    L.push('', `## Doesn't stay in place when the page scrolls (scrolled ${sc.scrolled}px)`);
    for (const m of sc.failed) L.push(`- ${m.id} "${m.name}": ${m.kind} in Figma (${m.kind === 'fixed' ? 'stays where it is' : 'sticks at the top once reached'}), so at ${m.expected}px from the window's top; the page has it at ${m.after}px`);
    L.push(`An ancestor with overflow hidden / auto / clip (or a transform) stops position: sticky; position: sticky needs top: 0; position: fixed needs no transformed ancestor.`);
  } else if (sc && sc.tagged && sc.scrolled) L.push(`- Scrolling: ${sc.tagged} sticky / fixed element${sc.tagged > 1 ? 's' : ''} stay in place when the page scrolls ✓`);
  else if (sc && sc.marked && !sc.tagged) L.push(`- Scrolling: ${sc.marked} layer${sc.marked > 1 ? 's are' : ' is'} sticky / fixed in Figma but not tagged on the page, so not checked`);
  if (r.geometry.deviations.length) {
    L.push('', `## Elements off by more than ${r.geometry.tolerance}px (largest first)`, '| id | layer | Figma x,y,w,h | page x,y,w,h | off by |', '|---|---|---|---|---|');
    for (const d of r.geometry.deviations.slice(0, cap(40))) L.push(`| ${d.id} | ${d.type} "${String(d.name).slice(0, 40)}" | ${d.figma.join(', ')} | ${d.page.join(', ')} | ${d.err}px |`);
    if (r.geometry.deviations.length > cap(40)) L.push(more(r.geometry.deviations.length - 40));
  }
  if (r.styles.deviations.length) {
    const by = r.styles.deviations.some(s => s.diffs.some(d => d[4]));
    L.push('', '## Styles that differ from Figma', `| id | layer | property | Figma | page |${by ? ' set by (the CSS rule the page\'s value comes from) |' : ''}`, `|---|---|---|---|---|${by ? '---|' : ''}`);
    let rows = 0;
    for (const s of r.styles.deviations) for (const [prop, fv, pv, , src] of s.diffs) if (rows++ < cap(60)) L.push(`| ${s.id} | ${s.type} "${String(s.name).slice(0, 40)}" | ${prop} | ${fv} | ${pv} |${by ? ` ${src || ''} |` : ''}`);
    if (rows > cap(60)) L.push(more(rows - 60));
    if (by) L.push('', GLOBAL_STYLES_NOTE);
    L.push('', UI_LIBRARY_NOTE);
  }
  const regions = (px.regions || []).filter(g => !g.fontOnly);
  if (regions.length && own >= 0.2) {
    L.push('', '## Where the pixels differ (largest first; open the diff image to see them)');
    for (const g of regions) {
      const l = g.layer;
      L.push(`- ${g.w}×${g.h} at ${g.x},${g.y}: ${l ? `in ${l.type} "${String(l.text || l.name).replace(/\s+/g, ' ').slice(0, 50)}" (${l.id})${l.tagged ? '' : ', not tagged'}` : 'across several layers'}`);
    }
    L.push('Compare these areas with the design (diff and design images, the values in spec.json): a missing or wrong image, icon, color, border, shadow, gap or text. Tag the layers named here to get their exact differences.');
  }
  if (cov && (cov.texts.untagged.length || cov.sections.untagged.length)) {
    L.push('', '## Not checked: layers without a data-figma-id tag');
    if (cov.sections.untagged.length) L.push(`- Sections (${cov.sections.untagged.length}): ${cov.sections.untagged.slice(0, cap(12)).map(u => `"${u.name}" (${u.id})`).join(', ')}${cov.sections.untagged.length > cap(12) ? ' …' : ''}`);
    if (cov.texts.untagged.length) L.push(`- Texts (${cov.texts.untagged.length}): ${cov.texts.untagged.slice(0, cap(15)).map(u => `"${String(u.text || u.name).replace(/\s+/g, ' ').slice(0, 30)}" (${u.id})`).join(', ')}${cov.texts.untagged.length > cap(15) ? ' …' : ''}`);
    if (cov.boxes.untagged.length) L.push(`- Painted boxes (${cov.boxes.untagged.length}): ${cov.boxes.untagged.slice(0, cap(10)).map(u => `${u.type} "${u.name}" (${u.id})`).join(', ')}${cov.boxes.untagged.length > cap(10) ? ' …' : ''}`);
    L.push('Tag each one on the element that draws it (data-figma-id="<id>"; in a component used several times, pass the id in as a prop) and verify again.');
    if (cov.texts.untagged.length) L.push('A text drawn by the same element as its box (a button\'s or a link\'s label) can\'t carry a second id: wrap the text in a <span> and tag the span with the text\'s id.');
  }
  const { reasons } = verdict(r);
  L.push('', !reasons.length
    ? `Result: matches the design${cov ? ' (every text and section checked)' : ''}.${r.fonts?.missing?.length ? ` Texts in ${r.fonts.missing.join(', ')} are drawn in a fallback font.` : ''}`
    : `Result: not done — ${reasons.join(', ')}. Fix them from the exact values (get_frame / spec.json) and verify again.`);
  return L.join('\n');
}
