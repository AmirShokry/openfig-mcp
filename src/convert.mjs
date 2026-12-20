// Node tree -> design spec (CSS per node, components, interactions, assets).
import { cssColor, gid, idOf, r2, hex, slug, sniffExt, fontWeight, NULL_GUID } from './util.mjs';
import { TokenRegistry, effectsCss, typographyCss } from './tokens.mjs';
import { describeInteractions, variantStates as variantStatesImpl, animationLoops, flattenStyles } from './interactions.mjs';

// properties an instance takes from its component (see Converter.instanceNode)
export const INSTANCE_SELF = ['fillPaints', 'strokePaints', 'effects', 'cornerRadius', 'rectangleCornerRadiiIndependent', 'rectangleTopLeftCornerRadius', 'rectangleTopRightCornerRadius', 'rectangleBottomLeftCornerRadius', 'rectangleBottomRightCornerRadius', 'frameMaskDisabled', 'strokeWeight', 'strokeAlign', 'opacity', 'blendMode', 'borderStrokeWeightsIndependent', 'borderTopWeight', 'borderRightWeight', 'borderBottomWeight', 'borderLeftWeight', 'dashPattern', 'styleIdForFill', 'styleIdForStrokeFill', 'styleIdForEffect', 'stackMode', 'stackSpacing', 'stackPadding', 'stackHorizontalPadding', 'stackVerticalPadding', 'stackPaddingRight', 'stackPaddingBottom', 'stackPrimaryAlignItems', 'stackCounterAlignItems', 'stackPrimarySizing', 'stackCounterSizing', 'stackWrap', 'stackCounterSpacing', 'variableConsumptionMap', 'prototypeInteractions', 'variableModeBySetMap'];
const VECTORISH = new Set(['VECTOR', 'STAR', 'LINE', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION']);
const CONTAINERS = new Set(['FRAME', 'SYMBOL', 'INSTANCE', 'SECTION', 'GROUP']);
export const AUTO_NAME = /^(frame|group|rectangle|ellipse|vector|line|star|polygon|union|subtract|intersect|exclude|mask group|component|instance|image|layer|property 1=.*)( \d+)?$/i;

const fin = v => (Number.isFinite(v) ? v : 0);

// ---- what an instance changes compared with its component (its own override records)
const LAYOUT_FIELDS = ['stackHorizontalPadding', 'stackVerticalPadding', 'stackPaddingRight', 'stackPaddingBottom', 'stackSpacing', 'stackCounterSpacing', 'stackPrimaryAlignItems', 'stackCounterAlignItems', 'stackPrimarySizing', 'stackCounterSizing', 'stackChildAlignSelf', 'stackChildPrimaryGrow', 'stackPositioning', 'stackMode', 'stackWrap', 'minSize', 'maxSize'];
const RADIUS_FIELDS = ['cornerRadius', 'rectangleCornerRadiiIndependent', 'rectangleTopLeftCornerRadius', 'rectangleTopRightCornerRadius', 'rectangleBottomLeftCornerRadius', 'rectangleBottomRightCornerRadius'];
const STROKE_FIELDS = ['strokeWeight', 'strokeAlign', 'borderStrokeWeightsIndependent', 'borderTopWeight', 'borderRightWeight', 'borderBottomWeight', 'borderLeftWeight', 'dashPattern'];
const TEXT_STYLE_FIELDS = ['fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'textDecoration', 'textCase', 'paragraphSpacing', 'textAlignHorizontal'];
const styleKey = ref => ref?.assetRef?.key || (ref?.guid && ref.guid.sessionID !== NULL_GUID ? gid(ref.guid) : null);
const paintsKey = ps => JSON.stringify((ps || []).filter(p => p.visible !== false).map(p => [p.type, p.color && cssColor(p.color, p.opacity ?? 1), p.colorVar?.value?.alias ? gid(p.colorVar.value.alias.guid || p.colorVar.value.alias) : null, p.image?.hash ? hex(p.image.hash) : null, (p.stops || []).map(t => [cssColor(t.color), r2(t.position)])]));
const fieldsKey = (n, ks) => JSON.stringify(ks.map(k => n[k] ?? null));

/**
 * A cropped image fill (scale mode "Crop", stored as STRETCH + a transform from the layer's unit box
 * into the image's unit box) as CSS background size/position in px. null when not cropped or rotated.
 */
export function imageCrop(p, w, h) {
  const t = p.transform;
  if (p.imageScaleMode !== 'STRETCH' || !t) return null;
  if (Math.abs(t.m01) > 1e-6 || Math.abs(t.m10) > 1e-6 || !(t.m00 > 0) || !(t.m11 > 0)) return null;
  if (Math.abs(t.m00 - 1) < 1e-6 && Math.abs(t.m11 - 1) < 1e-6 && Math.abs(t.m02) < 1e-6 && Math.abs(t.m12) < 1e-6) return null;
  const bw = fin(w) / t.m00, bh = fin(h) / t.m11; // full image size in layer px
  return { w: r2(bw), h: r2(bh), x: r2(-t.m02 * bw), y: r2(-t.m12 * bh) };
}

/** A layer's box in its parent as Figma laid it out (axis-aligned; rotated layers use their bounds). */
function figBox(n) {
  const rb = rotatedBox(n);
  if (rb) return { x: rb.x, y: rb.y, w: rb.w, h: rb.h };
  return { x: fin(n.transform?.m02), y: fin(n.transform?.m12), w: fin(n.size?.x), h: fin(n.size?.y) };
}

/**
 * Auto-layout children are placed by flexbox (gap, padding, alignment). Where Figma's stored position
 * differs from that (Figma rules CSS can't express, e.g. how a zero-width divider takes space), add
 * the exact difference as a margin so every child lands where Figma put it.
 */
const PADDING_NOTE = "Figma's padding is larger than the frame: Figma keeps the frame's fixed size and aligns the content inside it; the padding is reduced so the content lands where Figma puts it";

function alignToFigma(parent, children) {
  const mode = parent.stackMode;
  if ((mode !== 'HORIZONTAL' && mode !== 'VERTICAL') || parent.stackWrap === 'WRAP') return;
  const H = mode === 'HORIZONTAL';
  const pos = H ? 'x' : 'y', size = H ? 'w' : 'h', side = H ? 'margin-left' : 'margin-top';
  const start = H ? fin(parent.stackHorizontalPadding) : fin(parent.stackVerticalPadding);
  let gap = fin(parent.stackSpacing);
  let overflow = false;
  let startAligned = !parent.stackPrimaryAlignItems || parent.stackPrimaryAlignItems === 'MIN';
  if (/^SPACE_/.test(parent.stackPrimaryAlignItems || '')) {
    // Figma "auto" spacing = CSS space-between, except: one item is centered by Figma (CSS: start), and
    // content wider than the frame overlaps in Figma (CSS: packed from the start). Correct those.
    const flow = children.filter(c => c.box?.position !== 'absolute' && c._fig);
    const end = H ? fin(parent.stackPaddingRight) : fin(parent.stackPaddingBottom);
    const free = fin(H ? parent.size?.x : parent.size?.y) - start - end - flow.reduce((a, c) => a + c._fig[size], 0);
    if (flow.length > 1 && free >= 0) return; // browser distributes the space like Figma
    gap = 0; startAligned = true; overflow = flow.length > 1;
  }
  let prev = null;
  for (const c of children) {
    if (c.box?.position === 'absolute' || !c._fig) continue;
    const predicted = prev ? prev[pos] + prev[size] + gap : startAligned ? start : null;
    if (predicted !== null) {
      const delta = c._fig[pos] - predicted;
      if (Math.abs(delta) > 0.01) {
        // existing margin (a negative gap, a line's padding) + the difference
        c.box[side] = `${r2((parseFloat(c.box[side]) || 0) + delta)}px`;
      }
    }
    prev = c._fig;
  }
  return overflow ? 'overflow' : undefined;
}

/**
 * For a rotated or flipped layer, or a zero-width line: its axis-aligned bounding box in the parent
 * ({ x, y, w, h }), the matrix that draws the layer inside that box, and padding around a zero-width
 * line so its stroke has room to be drawn. null for an upright layer with an area.
 */
export function rotatedBox(n) {
  const t = n.transform || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const w = fin(n.size?.x), h = fin(n.size?.y);
  const upright = Math.abs(t.m01) < 1e-3 && Math.abs(t.m10) < 1e-3 && t.m00 > 0 && t.m11 > 0;
  if (upright && w >= 1 && h >= 1) return null;
  const pts = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => [t.m00 * x + t.m01 * y, t.m10 * x + t.m11 * y]);
  const x0 = Math.min(...pts.map(p => p[0])), y0 = Math.min(...pts.map(p => p[1]));
  const bw = Math.max(...pts.map(p => p[0])) - x0, bh = Math.max(...pts.map(p => p[1])) - y0;
  if (upright && bw >= 1 && bh >= 1) return null;
  // a centered stroke reaches half its weight either side of the line; inside/outside, its whole weight on one side
  const weight = Math.max(1, n.strokeWeight || 0);
  const stroke = Math.ceil(n.strokeAlign === 'CENTER' ? weight / 2 : weight);
  const pad = { w: bw < 1 ? stroke : 0, h: bh < 1 ? stroke : 0 };
  return { x: fin(t.m02) + x0, y: fin(t.m12) + y0, w: bw, h: bh, pad,
    matrix: { m00: t.m00, m01: t.m01, m02: pad.w - x0, m10: t.m10, m11: t.m11, m12: pad.h - y0 } };
}
/** A layer's key inside instances: its override key (what Figma uses in instance-path ids and overrides). */
export const keyOf = raw => (raw.overrideKey && raw.overrideKey.sessionID !== NULL_GUID ? gid(raw.overrideKey) : idOf(raw));

// ---------------------------------------------------------------- paints
function invert(t) {
  const det = t.m00 * t.m11 - t.m01 * t.m10 || 1e-9;
  const a = t.m11 / det, b = -t.m01 / det, c = -t.m10 / det, d = t.m00 / det;
  return { a, b, c, d, tx: -(a * t.m02 + b * t.m12), ty: -(c * t.m02 + d * t.m12) };
}
const apply = (i, x, y) => [i.a * x + i.b * y + i.tx, i.c * x + i.d * y + i.ty];

function stopColor(s, p, reg) { return (reg && s.colorVar && reg.aliasVar(s.colorVar)) || cssColor(s.color, p.opacity ?? 1); }

const BLEND_STEPS = 8;
/**
 * Gradient stops as { position, color } for CSS. Figma blends colour and alpha separately
 * (unpremultiplied); CSS gradients blend premultiplied. Where both change between two stops
 * (#333 into transparent black), CSS draws the middle too dark or too pale (measured against
 * Figma's own export: up to 18 levels per channel), so that stretch gets extra stops sampled as
 * Figma blends it. Stops bound to a variable stay as they are.
 */
function figmaStops(src, p, reg) {
  const out = [];
  src.forEach((s, i) => {
    const prev = src[i - 1], css = stopColor(s, p, reg);
    if (prev && !/^var\(/.test(out[out.length - 1].color) && !/^var\(/.test(css)) {
      const a = prev.color || {}, b = s.color || {};
      const da = Math.abs((a.a ?? 1) - (b.a ?? 1)) > 0.004;
      const dc = ['r', 'g', 'b'].some(k => Math.abs((a[k] || 0) - (b[k] || 0)) > 0.004);
      if (da && dc) {
        for (let k = 1; k < BLEND_STEPS; k++) {
          const t = k / BLEND_STEPS, mix = key => (a[key] ?? (key === 'a' ? 1 : 0)) + ((b[key] ?? (key === 'a' ? 1 : 0)) - (a[key] ?? (key === 'a' ? 1 : 0))) * t;
          out.push({ position: prev.position + (s.position - prev.position) * t, color: cssColor({ r: mix('r'), g: mix('g'), b: mix('b'), a: mix('a') }, p.opacity ?? 1) });
        }
      }
    }
    out.push({ position: s.position, color: css });
  });
  return out;
}

function gradientCss(p, w, h, reg) {
  const t = p.transform || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const inv = invert(t);
  const src = (p.stopsVar?.length ? p.stopsVar : p.stops) || [], stopsSrc = figmaStops(src, p, reg);
  if (p.type === 'GRADIENT_LINEAR') {
    const [x0, y0] = apply(inv, 0, 0.5), [x1, y1] = apply(inv, 1, 0.5);
    const sx = x0 * w, sy = y0 * h, ex = x1 * w, ey = y1 * h;
    const angle = Math.atan2(ex - sx, -(ey - sy));
    const deg = ((angle * 180 / Math.PI) % 360 + 360) % 360;
    const L = Math.abs(w * Math.sin(angle)) + Math.abs(h * Math.cos(angle)) || 1;
    const dir = [Math.sin(angle), -Math.cos(angle)];
    const proj = (x, y) => ((x - w / 2) * dir[0] + (y - h / 2) * dir[1]) / L + 0.5;
    const t0 = proj(sx, sy), t1 = proj(ex, ey);
    const stops = stopsSrc.map(s => `${s.color} ${r2((t0 + s.position * (t1 - t0)) * 100)}%`).join(', ');
    return `linear-gradient(${Math.round(deg)}deg, ${stops})`;
  }
  const [cx, cy] = apply(inv, 0.5, 0.5);
  const stops = stopsSrc.map(s => `${s.color} ${r2(s.position * 100)}%`).join(', ');
  if (p.type === 'GRADIENT_RADIAL' || p.type === 'GRADIENT_DIAMOND') {
    const [rx1, ry1] = apply(inv, 1, 0.5), [rx2, ry2] = apply(inv, 0.5, 1);
    const RAD = 1; // Figma's handles sit on the ellipse's edge (measured against Figma exports)
    const rx = RAD * Math.hypot((rx1 - cx) * w, (ry1 - cy) * h), ry = RAD * Math.hypot((rx2 - cx) * w, (ry2 - cy) * h);
    // a rotated or skewed ellipse can't be a CSS radial-gradient: draw it exactly as an SVG background
    // (SVG gradients blend unpremultiplied, as Figma does, so the stops need no extra samples)
    const ax = (rx1 - cx) * w, ay = (ry1 - cy) * h, bx = (rx2 - cx) * w, by = (ry2 - cy) * h;
    if ((Math.abs(ay) > 0.5 || Math.abs(bx) > 0.5) && w > 0 && h > 0) {
      const svgStops = src.map(s => `<stop offset='${r2(s.position)}' stop-color='${cssColor(s.color, 1).replace(/'/g, '')}' stop-opacity='${r2((s.color?.a ?? 1) * (p.opacity ?? 1))}'/>`).join('');
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${r2(w)}' height='${r2(h)}' viewBox='0 0 ${r2(w)} ${r2(h)}' preserveAspectRatio='none'><defs><radialGradient id='g' gradientUnits='userSpaceOnUse' cx='0' cy='0' r='1' gradientTransform='matrix(${[RAD * ax, RAD * ay, RAD * bx, RAD * by, cx * w, cy * h].map(v => r2(v)).join(' ')})'>${svgStops}</radialGradient></defs><rect width='100%' height='100%' fill='url(%23g)'/></svg>`;
      return `url("data:image/svg+xml,${svg.replace(/"/g, "'").replace(/</g, '%3C').replace(/>/g, '%3E')}") 0 0 / 100% 100% no-repeat`;
    }
    return `radial-gradient(${r2(rx)}px ${r2(ry)}px at ${r2(cx * 100)}% ${r2(cy * 100)}%, ${stops})`;
  }
  if (p.type === 'GRADIENT_ANGULAR') {
    const [ax, ay] = apply(inv, 1, 0.5);
    const from = Math.round((Math.atan2((ax - cx) * w, -(ay - cy) * h) * 180 / Math.PI + 360) % 360);
    return `conic-gradient(from ${from}deg at ${r2(cx * 100)}% ${r2(cy * 100)}%, ${stops})`;
  }
  return `/* ${p.type} */`;
}

/**
 * Underline / strikethrough that Figma drew for a text node (derivedTextData.decorations), for the
 * whole node (styleID null: every decoration) or one style run.
 */
function decorationMetrics(n, styleID) {
  const decos = (n.derivedTextData?.decorations || []).filter(d => styleID === null || styleID === undefined || (d.styleID || 0) === styleID);
  const rect = decos[0]?.rects?.[0];
  if (!rect) return null;
  const base = (n.derivedTextData?.baselines || []).find(b => rect.y >= b.position.y - (b.lineAscent || 0) && rect.y <= b.position.y + (b.lineHeight || 0)) || n.derivedTextData?.baselines?.[0];
  if (!base) return null;
  return { underline: rect.y >= base.position.y - 1, offset: rect.y - base.position.y, thickness: rect.h };
}

function decorationOf(n, styleID) {
  const decos = (n.derivedTextData?.decorations || []).filter(d => styleID === null || (d.styleID || 0) === styleID);
  const rect = decos[0]?.rects?.[0];
  if (!rect) return null;
  if (styleID === null) {
    // whole node only when the decoration spans (nearly) all the text
    const total = (n.derivedTextData?.baselines || []).reduce((a, b) => a + (b.width || 0), 0);
    const covered = decos.flatMap(d => d.rects || []).reduce((a, r) => a + r.w, 0);
    if (total && covered < total * 0.9) return null;
  }
  const base = (n.derivedTextData?.baselines || []).find(b => rect.y >= b.position.y - (b.lineAscent || 0) && rect.y <= b.position.y + (b.lineHeight || 0)) || n.derivedTextData?.baselines?.[0];
  return base && rect.y < base.position.y - (base.lineAscent || 10) * 0.15 ? 'line-through' : 'underline';
}

// ---------------------------------------------------------------- assets
export class AssetRegistry {
  constructor(doc) { this.doc = doc; this.images = new Map(); this.svgs = new Map(); this.rasters = new Map(); this.names = new Set(); }
  image(paint) {
    const h = hex(paint.image.hash);
    if (!this.images.has(h)) {
      const bytes = this.doc.readImage(h);
      const ext = bytes ? sniffExt(bytes) : 'png';
      this.images.set(h, { hash: h, file: `${h.slice(0, 16)}.${ext}`, missing: !bytes, width: paint.originalImageWidth, height: paint.originalImageHeight });
    }
    return `assets/${this.images.get(h).file}`;
  }
  _name(base, ext) {
    let name = `${slug(base).slice(0, 48) || 'asset'}.${ext}`, i = 2;
    while (this.names.has(name)) name = `${slug(base).slice(0, 48) || 'asset'}-${i++}.${ext}`;
    this.names.add(name); return name;
  }
  svg(node, key, label, src = {}) {
    if (!this.svgs.has(key)) this.svgs.set(key, { file: this._name(label, 'svg'), node, ...src });
    return `assets/${this.svgs.get(key).file}`;
  }
  raster(node, label, src = {}) {
    const key = idOf(node);
    if (!this.rasters.has(key)) this.rasters.set(key, { file: this._name(label, 'png'), node, ...src });
    return `assets/${this.rasters.get(key).file}`;
  }
}

// ---------------------------------------------------------------- converter
export class Converter {
  static seq = 0;
  constructor(doc, opts = {}) {
    this.doc = doc;
    this.tokens = opts.tokens || new TokenRegistry(doc);
    this.assets = opts.assets || new AssetRegistry(doc);
    this.components = new Map(); // symbolId -> info
    this.fonts = new Map();
    this.interactions = [];
    this.stats = { nodes: 0, hidden: 0, text: 0, instances: 0, vectors: 0, images: 0 };
    this.iconMaxSize = opts.iconMaxSize ?? 64;
    // 'exact' (default): text boxes get the size Figma measured, so the layout matches the file whatever
    // font the browser has. 'fluid': hug-sized text is left to the browser (needs the design's fonts).
    this.textSizing = opts.textSizing === 'fluid' ? 'fluid' : 'exact'; // exact: text boxes get the size Figma measured
  }

  // ---- overrides & component properties
  /**
   * What an instance's own overrides change compared with its component, layer by layer:
   * [{ layer, what: ['text "Sign in"', 'fill → #fff', 'hidden', 'swapped to Arrow', …] }].
   * Figma also writes records that repeat the component's value: those aren't changes.
   */
  instanceChanges(inst, sym) {
    const out = [];
    const findByKeys = keys => {
      let scope = sym, node = null;
      for (let i = 0; i < keys.length; i++) {
        if (i) { if (node?.type !== 'INSTANCE') return null; scope = this.doc.node(gid(node.symbolData?.symbolID)); if (!scope) return null; }
        if (i === 0 && keys.length === 1 && (keyOf(scope) === keys[0] || idOf(scope) === keys[0])) return scope;
        node = null;
        const stack = [...this.doc.children(scope)];
        while (stack.length) { const c = stack.shift(); if (keyOf(c) === keys[i] || idOf(c) === keys[i]) { node = c; break; } if (c.type !== 'INSTANCE') stack.push(...this.doc.children(c)); }
        if (!node) return null;
      }
      return node;
    };
    const paintText = (st, ps) => {
      if (st) return st.name;
      const vis = (ps || []).filter(p => p.visible !== false);
      if (!vis.length) return 'none';
      return vis.length === 1 && vis[0].type === 'SOLID' ? cssColor(vis[0].color, vis[0].opacity ?? 1) : vis.map(p => p.type.toLowerCase().replace(/^gradient_/, '') + (p.type.startsWith('GRADIENT') ? ' gradient' : '')).join(' + ');
    };
    for (const o of inst.symbolData?.symbolOverrides || []) {
      const keys = o.guidPath?.guids?.map(gid);
      if (!keys?.length) continue;
      const t = findByKeys(keys);
      if (!t) continue;
      const m = { ...t, ...o }, what = [];
      const has = ks => ks.some(k => k in o);
      if ('textData' in o && (m.textData?.characters ?? '') !== (t.textData?.characters ?? '')) {
        const c = (m.textData?.characters ?? '').replace(/\s+/g, ' ');
        what.push(`text "${c.length > 40 ? c.slice(0, 40) + '…' : c}"`);
      }
      if ('visible' in o && (m.visible !== false) !== (t.visible !== false)) what.push(m.visible === false ? 'hidden' : 'shown');
      if ('overriddenSymbolID' in o && t.type === 'INSTANCE' && gid(o.overriddenSymbolID) !== gid(t.overriddenSymbolID || t.symbolData?.symbolID)) {
        const to = this.doc.node(gid(o.overriddenSymbolID));
        what.push(`swapped to ${to ? this.doc.componentName(to) : gid(o.overriddenSymbolID)}`);
      }
      for (const [label, paintK, styleK] of [['fill', 'fillPaints', 'styleIdForFill'], ['stroke', 'strokePaints', 'styleIdForStrokeFill']]) {
        if (!has([paintK, styleK])) continue;
        const eff = n => styleKey(n[styleK]) && this.doc.styleRef(n[styleK]) ? 'style:' + styleKey(n[styleK]) : paintsKey(n[paintK]);
        if (eff(m) !== eff(t)) what.push(`${label} → ${paintText(this.doc.styleRef(m[styleK]), m[paintK])}`);
      }
      if (has(STROKE_FIELDS) && fieldsKey(m, STROKE_FIELDS) !== fieldsKey(t, STROKE_FIELDS)) what.push('stroke width/style');
      if (has(['effects', 'styleIdForEffect'])) {
        const eff = n => styleKey(n.styleIdForEffect) && this.doc.styleRef(n.styleIdForEffect) ? 'style:' + styleKey(n.styleIdForEffect) : JSON.stringify((n.effects || []).filter(e => e.visible !== false).map(e => [e.type, e.color && cssColor(e.color), r2(e.radius || 0), r2(e.offset?.x || 0), r2(e.offset?.y || 0), r2(e.spread || 0)]));
        if (eff(m) !== eff(t)) { const st = this.doc.styleRef(m.styleIdForEffect); what.push(st ? `effect → ${st.name}` : (m.effects || []).some(e => e.visible !== false) ? 'effect' : 'effect removed'); }
      }
      if (has(['styleIdForText', ...TEXT_STYLE_FIELDS])) {
        const eff = n => styleKey(n.styleIdForText) && this.doc.styleRef(n.styleIdForText) ? 'style:' + styleKey(n.styleIdForText) : fieldsKey(n, TEXT_STYLE_FIELDS);
        if (eff(m) !== eff(t)) { const st = this.doc.styleRef(m.styleIdForText); what.push(st ? `text style → ${st.name}` : 'text style'); }
      }
      if (has(RADIUS_FIELDS) && fieldsKey(m, RADIUS_FIELDS) !== fieldsKey(t, RADIUS_FIELDS)) what.push('corner radius');
      if (has(LAYOUT_FIELDS) && fieldsKey(m, LAYOUT_FIELDS) !== fieldsKey(t, LAYOUT_FIELDS)) what.push('layout (padding / gap / alignment / sizing)');
      if ('opacity' in o && r2(m.opacity ?? 1) !== r2(t.opacity ?? 1)) what.push(`opacity ${r2(m.opacity ?? 1)}`);
      if (what.length) out.push({ layer: t === sym ? '(root)' : t.name, what });
    }
    return out;
  }

  overrideMap(inst) {
    const m = new Map();
    for (const o of inst.derivedSymbolData || []) {
      const k = o.guidPath?.guids?.map(gid).join('/'); if (!k) continue;
      // Figma stores NaN sizes/transforms for layers it hasn't laid out: ignore those values
      let e = o;
      if (o.size && !(Number.isFinite(o.size.x) && Number.isFinite(o.size.y))) { e = { ...e, _noLayout: true }; delete e.size; } // Figma left it out of the layout
      if (o.transform && !Object.values(o.transform).every(Number.isFinite)) { e = e === o ? { ...e } : e; delete e.transform; }
      m.set(k, e);
    }
    for (const o of inst.symbolData?.symbolOverrides || []) {
      const k = o.guidPath?.guids?.map(gid).join('/'); if (!k) continue;
      m.set(k, { ...(m.get(k) || {}), ...o });
    }
    return m;
  }
  applyContext(raw, ctx) {
    let n = raw;
    const overridden = new Map(); // field -> level index of the outermost override that set it
    const setKeys = new Set(); // every field an override (or derived data) set on this layer
    if (ctx.levels.length) {
      const key = keyOf(raw);
      for (let i = ctx.levels.length - 1; i >= 0; i--) { // innermost first, outermost wins
        const { map, prefix } = ctx.levels[i];
        const o = map.get([...prefix, key].join('/'));
        if (o) {
          n = n === raw ? { ...raw } : n;
          for (const [k, v] of Object.entries(o)) {
            if (k === 'guidPath' || k === 'guid' || k === 'parentIndex' || k === 'overrideKey') continue;
            if (k === 'textData' || k === 'visible' || k === 'overriddenSymbolID') overridden.set(k, i);
            setKeys.add(k);
            if (k === 'componentPropAssignments' && n.componentPropAssignments?.length) {
              // merge by property: the override replaces only the properties it sets
              const m = new Map(n.componentPropAssignments.map(a => [gid(a.defID), a]));
              for (const a of v || []) m.set(gid(a.defID), a);
              n[k] = [...m.values()];
            } else n[k] = v;
          }
        }
      }
    }
    if (setKeys.size) Object.defineProperty(n, '_overridden', { value: setKeys, enumerable: false });
    if (raw.componentPropRefs?.length && ctx.props.size) {
      // Property values vs overrides: an override made by an outer instance wins over the property;
      // an override made by the instance that owns the property wins over its default value only.
      const owner = ctx.levels.length - 1;
      const FIELD = { VISIBLE: 'visible', TEXT_DATA: 'textData', OVERRIDDEN_SYMBOL_ID: 'overriddenSymbolID' };
      for (const ref of raw.componentPropRefs) {
        if (ref.isDeleted) continue;
        const id = gid(ref.defID);
        const v = ctx.props.get(id); if (!v) continue;
        const field = FIELD[ref.componentPropNodeField];
        if (!field) continue;
        const lvl = overridden.get(field);
        if (lvl !== undefined && (lvl < owner || !ctx.explicit?.has(id))) continue;
        n = n === raw ? { ...raw } : n;
        if (field === 'visible' && v.boolValue !== undefined) n.visible = v.boolValue;
        else if (field === 'textData' && v.textValue) n.textData = v.textValue;
        else if (field === 'overriddenSymbolID' && v.guidValue) n.overriddenSymbolID = v.guidValue;
      }
    }
    return n;
  }

  // ---- css
  fill(n, w, h) {
    const paints = (n.fillPaints || []).filter(p => p.visible !== false && (p.opacity ?? 1) > 0);
    if (!paints.length) return null;
    const layers = paints.map(p => this.paint(p, w, h)).filter(Boolean).reverse();
    // CSS allows a plain color only as the bottom background layer (anywhere else the whole
    // declaration is dropped): color layers above an image or gradient become one-color gradients
    return layers.map((l, i) => (i < layers.length - 1 && !/(gradient|url)\(/.test(l) ? `linear-gradient(${l}, ${l})` : l)).join(', ');
  }
  paint(p, w, h) {
    if (p.type === 'SOLID') return (p.colorVar && this.tokens.aliasVar(p.colorVar)) || cssColor(p.color, p.opacity ?? 1);
    if (p.type?.startsWith('GRADIENT')) return gradientCss(p, w, h, this.tokens);
    if (p.type === 'IMAGE' && p.image?.hash) {
      this.stats.images++;
      const url = this.assets.image(p);
      const crop = imageCrop(p, w, h);
      if (crop) return `url(${url}) ${crop.x}px ${crop.y}px / ${crop.w}px ${crop.h}px no-repeat`;
      const fit = { FILL: 'cover', FIT: 'contain', STRETCH: '100% 100%' }[p.imageScaleMode];
      if (p.imageScaleMode === 'TILE') return `url(${url}) 0 0 / ${r2((p.originalImageWidth || 100) * (p.scalingFactor || 1))}px repeat`;
      return `url(${url}) center / ${fit || 'cover'} no-repeat`;
    }
    return null;
  }
  isSolidOnly(n) { const f = (n.fillPaints || []).filter(p => p.visible !== false); return f.length === 1 && f[0].type === 'SOLID'; }

  boxCss(n, parent, isRoot, kids = []) {
    const css = {};
    const t = n.transform || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
    const pAuto = parent && parent.stackMode && parent.stackMode !== 'NONE' && parent.stackMode !== 'GRID';
    const inFlow = pAuto && n.stackPositioning !== 'ABSOLUTE';
    if (!isRoot && !inFlow) { css.position = 'absolute'; css.left = `${r2(fin(t.m02))}px`; css.top = `${r2(fin(t.m12))}px`; }
    if (!isRoot) {
      const isIdentity = Math.abs(t.m00 - 1) < 1e-4 && Math.abs(t.m11 - 1) < 1e-4 && Math.abs(t.m01) < 1e-4 && Math.abs(t.m10) < 1e-4;
      if (!isIdentity) {
        const rot = Math.atan2(t.m10, t.m00), det = t.m00 * t.m11 - t.m01 * t.m10;
        // a pure rotation only when both axes stay unit-length and perpendicular (else skew/scale: matrix)
        const pure = det > 0 && Math.abs(Math.hypot(t.m00, t.m10) - 1) < 1e-3 && Math.abs(Math.hypot(t.m01, t.m11) - 1) < 1e-3 && Math.abs(t.m00 * t.m01 + t.m10 * t.m11) < 1e-3;
        css.transform = pure ? `rotate(${r2(rot * 180 / Math.PI)}deg)` : `matrix(${[t.m00, t.m10, t.m01, t.m11, 0, 0].map(v => +v.toFixed(6)).join(', ')})`;
        css['transform-origin'] = '0 0';
      }
    }
    // every in-flow element is a containing block for its absolutely-positioned children
    if (inFlow) css.position = 'relative';
    const w = fin(n.size?.x), h = fin(n.size?.y);
    const horizontalParent = parent?.stackMode === 'HORIZONTAL';
    // own hug sizing
    const auto = n.stackMode && n.stackMode !== 'NONE';
    const hugPrimary = auto && n.stackPrimarySizing && n.stackPrimarySizing !== 'FIXED';
    const hugCounter = auto && n.stackCounterSizing && n.stackCounterSizing !== 'FIXED';
    let hugW = n.stackMode === 'HORIZONTAL' ? hugPrimary : n.stackMode === 'VERTICAL' ? hugCounter : false;
    let hugH = n.stackMode === 'VERTICAL' ? hugPrimary : n.stackMode === 'HORIZONTAL' ? hugCounter : false;
    // Figma: a container can't hug along an axis where a child fills it (it then keeps its size)
    if (auto && (hugW || hugH)) {
      const flow = kids.filter(k => k.visible !== false && k.stackPositioning !== 'ABSOLUTE');
      const grows = flow.some(k => k.stackChildPrimaryGrow > 0), stretches = flow.some(k => k.stackChildAlignSelf === 'STRETCH');
      if (n.stackMode === 'HORIZONTAL') { if (grows) hugW = false; if (stretches) hugH = false; }
      else { if (grows) hugH = false; if (stretches) hugW = false; }
      // nothing to hug: Figma keeps the frame's size (CSS would collapse it to its padding)
      if (!flow.length) { hugW = false; hugH = false; }
    }
    if (n.type === 'TEXT') { hugW = n.textAutoResize === 'WIDTH_AND_HEIGHT'; hugH = n.textAutoResize === 'WIDTH_AND_HEIGHT' || n.textAutoResize === 'HEIGHT'; }
    // exact text sizing: the box Figma measured (font-independent layout); the hug intent is kept as a note
    if (n.type === 'TEXT' && this.textSizing === 'exact' && (hugW || hugH)) {
      css['/* sizing */'] = hugW ? 'hugs its text in Figma (width and height set to the size Figma measured)' : 'height hugs its text in Figma (set to the height Figma measured)';
      hugW = false; hugH = false;
    }
    let fillW = false, fillH = false;
    if (inFlow) {
      const grow = n.stackChildPrimaryGrow > 0, stretch = n.stackChildAlignSelf === 'STRETCH';
      if (horizontalParent) { fillW = grow; fillH = stretch; } else { fillH = grow; fillW = stretch; }
      if (grow) css.flex = '1 1 0';
      if (stretch) css['align-self'] = 'stretch';
      else if (n.stackChildAlignSelf && n.stackChildAlignSelf !== 'AUTO') css['align-self'] = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', BASELINE: 'baseline' }[n.stackChildAlignSelf];
      for (const [k, c] of [['Top', 'margin-top'], ['Right', 'margin-right'], ['Bottom', 'margin-bottom'], ['Left', 'margin-left']]) if (n[`stackChildMargin${k}`]) css[c] = `${r2(n[`stackChildMargin${k}`])}px`;
      css['flex-shrink'] = grow ? undefined : 0;
    }
    if (!fillW && !(hugW && !isRoot)) css.width = `${r2(w)}px`;
    if (!fillH && !(hugH && !isRoot)) css.height = `${r2(h)}px`;
    if (fillW && !horizontalParent) css.width = 'auto';
    if (isRoot) css.position = 'relative';
    // min / max width and height (auto-layout constraints)
    const mn = n.minSize?.value, mx = n.maxSize?.value;
    if (mn?.x > 0) css['min-width'] = `${r2(mn.x)}px`;
    if (mn?.y > 0) css['min-height'] = `${r2(mn.y)}px`;
    if (mx?.x > 0 && Number.isFinite(mx.x) && mx.x < 1e6) css['max-width'] = `${r2(mx.x)}px`;
    if (mx?.y > 0 && Number.isFinite(mx.y) && mx.y < 1e6) css['max-height'] = `${r2(mx.y)}px`;
    // a child that fills the cross axis up to a max size: CSS puts a clamped stretched item at the start,
    // Figma aligns it like the parent's other children -> 100% + max + the parent's alignment
    if (inFlow && css['align-self'] === 'stretch' && css[horizontalParent ? 'max-height' : 'max-width']) {
      css['align-self'] = { CENTER: 'center', MAX: 'flex-end' }[parent.stackCounterAlignItems] || 'flex-start';
      css[horizontalParent ? 'height' : 'width'] = '100%';
    }
    if (inFlow && parent.stackSpacing < 0 && n._index > 0) css[horizontalParent ? 'margin-left' : 'margin-top'] = `${r2(parent.stackSpacing)}px`;
    if (Object.keys(css).length && css['flex-shrink'] === undefined) delete css['flex-shrink'];
    return css;
  }

  styleCss(n) {
    const css = {};
    let strokeShadows = [];
    const w = fin(n.size?.x), h = fin(n.size?.y);
    const cm = this.consumption(n);
    if (n.stackMode && n.stackMode !== 'NONE') {
      if (n.stackMode === 'GRID') css.display = 'grid';
      else { css.display = 'flex'; if (n.stackMode === 'VERTICAL') css['flex-direction'] = 'column'; }
      if (n.stackReverseZIndex) css['/* z-order */'] = 'first child on top';
      const sp = n.stackSpacing || 0;
      const between = /^SPACE_/.test(n.stackPrimaryAlignItems || '');
      if (sp > 0 && !between) css.gap = cm.STACK_SPACING || `${r2(sp)}px`;
      if (n.stackWrap === 'WRAP') { css['flex-wrap'] = 'wrap'; if (n.stackCounterSpacing) css['row-gap'] = cm.STACK_COUNTER_SPACING || `${r2(n.stackCounterSpacing)}px`; }
      // stackHorizontalPadding / stackVerticalPadding are the left and top padding; an unset right or bottom
      // padding is 0 (Figma's own layout of such frames leaves nothing at the end)
      let pl = n.stackHorizontalPadding ?? 0, pt = n.stackVerticalPadding ?? 0, pr = n.stackPaddingRight ?? 0, pb = n.stackPaddingBottom ?? 0;
      // Padding larger than the box (e.g. a desktop frame's padding kept on a narrow mobile copy): Figma keeps
      // the size and places the content as if the padding fitted; CSS would grow the box to the padding. Shrink
      // the padding to the box, keeping the content where Figma puts it (centered content: its center).
      const fit = (size, a, b, align) => {
        if (a + b <= size + 0.01) return null;
        const start = align === 'CENTER' ? (size + a - b) / 2 : align === 'MAX' ? size - Math.min(b, size) : Math.min(a, size);
        const a2 = Math.max(0, Math.min(size, start));
        return [a2, size - a2];
      };
      const H = n.stackMode === 'HORIZONTAL';
      const fx = fit(w, pl, pr, H ? n.stackPrimaryAlignItems : n.stackCounterAlignItems), fy = fit(h, pt, pb, H ? n.stackCounterAlignItems : n.stackPrimaryAlignItems);
      if (fx) { [pl, pr] = fx; css['/* padding */'] = PADDING_NOTE; }
      if (fy) { [pt, pb] = fy; css['/* padding */'] = PADDING_NOTE; }
      const tok = (k, v, fitted) => (!fitted && cm[k]) || `${r2(v)}px`;
      if (pt || pr || pb || pl) css.padding = [tok('STACK_PADDING_TOP', pt, fy), tok('STACK_PADDING_RIGHT', pr, fx), tok('STACK_PADDING_BOTTOM', pb, fy), tok('STACK_PADDING_LEFT', pl, fx)].join(' ');
      const jc = { MIN: null, CENTER: 'center', MAX: 'flex-end', SPACE_EVENLY: 'space-between', SPACE_BETWEEN: 'space-between', SPACE_AROUND: 'space-around', SPACE_EVENLY_CSS: 'space-evenly' }[n.stackPrimaryAlignItems];
      const ai = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', BASELINE: 'baseline' }[n.stackCounterAlignItems || 'MIN'];
      if (jc) css['justify-content'] = jc;
      css['align-items'] = ai;
    }
    if (n.type !== 'TEXT') {
      // with a fill style, the style's paints are the source of truth (the layer's copy can be stale)
      const st = this.doc.styleRef(n.styleIdForFill);
      const bg = this.fill(st?.fillPaints?.length ? { ...n, fillPaints: st.fillPaints } : n, w, h);
      if (bg) {
        css.background = st && this.isSolidOnly(n) && !bg.startsWith('var(') ? `var(${this.tokens.styleVar(st)}, ${bg})` : bg;
      }
    }
    // strokes
    const strokeStyle = this.doc.styleRef(n.styleIdForStrokeFill);
    const strokes = ((strokeStyle?.fillPaints?.length ? strokeStyle.fillPaints : n.strokePaints) || []).filter(p => p.visible !== false);
    // text strokes: -webkit-text-stroke is centered on the outline; an outside stroke is drawn at twice
    // the width under the fill (paint-order), an inside one at twice the width over it
    if (n.type === 'TEXT' && strokes.length && n.strokeWeight > 0 && (strokes[0].type === 'SOLID' || strokes[0].type?.startsWith('GRADIENT'))) {
      // CSS text strokes can't be gradients: use the gradient's first color, and note the gradient
      const s0 = strokes[0];
      const c = s0.type === 'SOLID' ? this.paint(s0, w, h) : cssColor(s0.stops?.[0]?.color || { r: 0, g: 0, b: 0, a: 1 }, s0.opacity ?? 1);
      if (s0.type !== 'SOLID') css['/* text stroke gradient */'] = this.paint(s0, w, h);
      const align = n.strokeAlign || 'CENTER';
      css['-webkit-text-stroke'] = `${r2(align === 'CENTER' ? n.strokeWeight : n.strokeWeight * 2)}px ${c}`;
      if (align === 'OUTSIDE') css['paint-order'] = 'stroke fill';
      if (align === 'INSIDE') css['/* text stroke */'] = 'inside stroke (approximated: CSS strokes are centered)';
    }
    const sw4 = this.strokeSides(n);
    if (strokes.length && sw4.sides.some(v => v > 0) && !VECTORISH.has(n.type) && n.type !== 'TEXT') {
      let c = this.paint(strokes[0], w, h) || 'currentColor';
      if (c.includes('gradient(')) { css['/* stroke */'] = `gradient stroke: ${c}`; c = cssColor(strokes[0].stops?.[0]?.color || { r: 0, g: 0, b: 0, a: 1 }); }
      const st = this.doc.styleRef(n.styleIdForStrokeFill);
      if (st && !c.startsWith('var(')) c = `var(${this.tokens.styleVar(st)}, ${c})`;
      const style = n.dashPattern?.length ? 'dashed' : 'solid';
      const { sides, uniform } = sw4;
      // per-side weights are written in px (their resolved values): variants that store the same weight
      // with and without a variable must not look different to the state comparison
      const sw = n.borderStrokeWeightsIndependent ? `${r2(sides[0])}px` : (cm.STROKE_WEIGHT || `${r2(sides[0])}px`);
      if (!uniform) {
        // Figma strokes take no layout space (unless "include strokes in layout" is on): per-side
        // strokes become inset shadows; real borders only when they count in layout or are dashed
        const [t, r, b, l] = sides;
        if (n.strokesIncludedInLayout || style === 'dashed') {
          ['top', 'right', 'bottom', 'left'].forEach((s, i) => { if (sides[i]) css[`border-${s}`] = `${r2(sides[i])}px ${style} ${c}`; });
        } else {
          strokeShadows = [t && `inset 0 ${r2(t)}px 0 0 ${c}`, b && `inset 0 -${r2(b)}px 0 0 ${c}`, l && `inset ${r2(l)}px 0 0 0 ${c}`, r && `inset -${r2(r)}px 0 0 0 ${c}`].filter(Boolean);
        }
      } else {
        // Figma strokes never affect layout -> outline (inside: negative offset) instead of border
        const weight = sides[0];
        css.outline = `${sw} ${style} ${c}`;
        const off = n.strokeAlign === 'OUTSIDE' ? 0 : n.strokeAlign === 'CENTER' ? weight / 2 : weight;
        if (off) css['outline-offset'] = `-${r2(off)}px`;
      }
    }
    // radius
    // radius: Figma clamps to half the shorter side; anything at/over that is a pill
    const half = Math.min(w, h) / 2;
    const rad = x => (x >= half && half > 0 ? '9999px' : `${r2(x)}px`);
    if (n.type === 'ELLIPSE') css['border-radius'] = '50%';
    else if (n.rectangleCornerRadiiIndependent) {
      const v = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(k => n[`rectangle${k}CornerRadius`] ?? 0);
      if (v.some(Boolean)) css['border-radius'] = v.map(rad).join(' ');
    } else if (n.cornerRadius) css['border-radius'] = cm.CORNER_RADIUS && n.cornerRadius < half ? cm.CORNER_RADIUS : rad(n.cornerRadius);
    if (n.opacity != null && n.opacity < 1) css.opacity = cm.OPACITY || r2(n.opacity);
    if (n.blendMode && !['NORMAL', 'PASS_THROUGH'].includes(n.blendMode)) css['mix-blend-mode'] = n.blendMode.toLowerCase().replace(/_/g, '-').replace('linear-burn', 'color-burn').replace('linear-dodge', 'color-dodge');
    // with an effect style, the style is the source of truth (the layer keeps a copy that can be stale)
    const est = this.doc.styleRef(n.styleIdForEffect);
    const fx = effectsCss(est?.effects?.length ? est.effects : n.effects, this.tokens);
    if (fx['box-shadow'] && est) fx['box-shadow'] = `var(${this.tokens.styleVar(est)}, ${fx['box-shadow']})`;
    if (n.type === 'TEXT' && fx['box-shadow']) {
      // text layers: drop shadows become text-shadow (no spread / inset in CSS text-shadow)
      const ts = (n.effects || []).filter(e => e.visible !== false && e.type === 'DROP_SHADOW')
        .map(e => `${r2(e.offset?.x || 0)}px ${r2(e.offset?.y || 0)}px ${r2(e.radius || 0)}px ${(e.colorVar && this.tokens.aliasVar(e.colorVar)) || cssColor(e.color)}`);
      if (ts.length) fx['text-shadow'] = ts.reverse().join(', '); // CSS: first shadow on top
      delete fx['box-shadow'];
    }
    // A layer without a fill casts its shadow from its content's shape, not its box (Figma follows the
    // children's alpha): CSS box-shadow would draw a rectangle, filter: drop-shadow follows the content
    // ...unless the layer clips its content and a filled child covers it whole: then the content's shape
    // is the box, and box-shadow is exact (and keeps the shadow's spread, which drop-shadow can't draw)
    const filled = x => (x.fillPaints || []).some(p => p.visible !== false && (p.opacity ?? 1) > 0);
    const clips = CONTAINERS.has(n.type) && n.type !== 'SECTION' && n.type !== 'GROUP' && n.frameMaskDisabled !== true && !n.resizeToFit;
    const covered = () => clips && this.doc.children(n).some(c => {
      const t = c.transform || {};
      const opaque = (c.fillPaints || []).some(p => p.visible !== false && (p.opacity ?? 1) >= 0.99 && (p.type === 'IMAGE' || (p.type === 'SOLID' && (p.color?.a ?? 1) >= 0.99)) && (!p.blendMode || p.blendMode === 'NORMAL'));
      if (c.visible === false || !opaque || Math.abs(t.m01 || 0) > 1e-3 || Math.abs(t.m10 || 0) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0) return false;
      const x = t.m02 || 0, y = t.m12 || 0;
      return x <= 0.01 && y <= 0.01 && x + (c.size?.x || 0) >= (n.size?.x || 0) - 0.01 && y + (c.size?.y || 0) >= (n.size?.y || 0) - 0.01
        && (c.opacity ?? 1) >= 1 && !((c.cornerRadius || 0) > 0 && !(x < -0.01 || y < -0.01));
    });
    const hasFill = filled(n) || (fx['box-shadow'] && covered());
    if (fx['box-shadow'] && !hasFill && n.type !== 'TEXT') {
      const drops = (est?.effects?.length ? est.effects : n.effects || []).filter(e => e.visible !== false && e.type === 'DROP_SHADOW')
        .map(e => `drop-shadow(${r2(e.offset?.x || 0)}px ${r2(e.offset?.y || 0)}px ${r2((e.radius || 0) / 2)}px ${(e.colorVar && this.tokens.aliasVar(e.colorVar)) || cssColor(e.color)})`);
      delete fx['box-shadow'];
      if (drops.length) fx.filter = [fx.filter, ...drops.reverse()].filter(Boolean).join(' ');
    }
    Object.assign(css, fx);
    if (strokeShadows.length) css['box-shadow'] = [...strokeShadows, css['box-shadow']].filter(Boolean).join(', ');
    if (CONTAINERS.has(n.type) && n.type !== 'SECTION' && n.frameMaskDisabled !== true && n.type !== 'GROUP' && !n.resizeToFit) css.overflow = 'hidden';
    if (n.scrollDirection && n.scrollDirection !== 'NONE') css.overflow = n.scrollDirection === 'VERTICAL' ? 'hidden auto' : n.scrollDirection === 'HORIZONTAL' ? 'auto hidden' : 'auto';
    if (n.type === 'TEXT') Object.assign(css, this.textCss(n, cm));
    return css;
  }

  /**
   * Where the text itself sits inside its box, from Figma's laid-out glyphs: { x, width, lines, lineWidths }
   * (px, relative to the box; trailing spaces don't count). A fixed-width text box is often wider than
   * its text (a 284px box around a 264px title). null when Figma stored no layout.
   */
  textInk(n) {
    const glyphs = n.derivedTextData?.glyphs, lines = n.derivedTextData?.baselines;
    if (!glyphs?.length || !lines?.length) return null;
    const chars = [...(n.textData?.characters || '')];
    // a layout stored for other text (an instance whose text was overridden without a new layout) doesn't count
    const end = lines[lines.length - 1].endCharacter;
    if (lines[0].firstCharacter !== 0 || !(end === chars.length || end === chars.length + 1)) return null;
    const out = lines.map(l => {
      let x0 = Infinity, x1 = -Infinity;
      for (const g of glyphs) {
        const i = g.firstCharacter;
        if (i < l.firstCharacter || i >= l.endCharacter || /\s/.test(chars[i] ?? ' ')) continue;
        x0 = Math.min(x0, g.position.x); x1 = Math.max(x1, g.position.x + (g.advance || 0) * (g.fontSize || n.fontSize || 0));
      }
      return x1 > x0 ? { x0, x1 } : null;
    }).filter(Boolean);
    if (!out.length) return null;
    const x = Math.min(...out.map(l => l.x0)), right = Math.max(...out.map(l => l.x1));
    return { x: r2(x), width: r2(right - x), lines: lines.length, ...(out.length > 1 ? { lineWidths: out.map(l => r2(l.x1 - l.x0)) } : {}) };
  }

  /**
   * Stroke weights as Figma draws them: [top, right, bottom, left] and whether they differ per side.
   * A weight bound to a variable takes the variable's value (default mode; the CSS uses the variable)
   * over the copy stored on the layer, which can be stale or 0. "Independent" weights with no side
   * stored fall back to the uniform weight.
   */
  strokeSides(n) {
    const bound = {};
    for (const e of n.variableConsumptionMap?.entries || []) {
      const alias = e.variableData?.value?.alias;
      const v = alias && this.doc.resolveVariable(alias, new Map())?.floatValue;
      if (typeof v === 'number' && e.variableField) bound[e.variableField] = v;
    }
    const all = bound.STROKE_WEIGHT ?? n.strokeWeight ?? 0;
    if (!n.borderStrokeWeightsIndependent) return { sides: [all, all, all, all], uniform: true, all };
    const keys = ['Top', 'Right', 'Bottom', 'Left'];
    const raw = keys.map(k => bound[`BORDER_${k.toUpperCase()}_WEIGHT`] ?? n[`border${k}Weight`]);
    let sides = raw.every(v => v === undefined) ? [all, all, all, all] : raw.map(v => v ?? 0);
    // every side 0, yet Figma stored the stroke's outline: Figma draws it, at the uniform weight
    if (sides.every(v => !v) && all > 0 && n.strokeGeometry?.length) sides = [all, all, all, all];
    return { sides, uniform: sides.every(v => v === sides[0]), all: sides[0] };
  }

  consumption(n) {
    const out = {};
    for (const e of n.variableConsumptionMap?.entries || []) {
      const v = this.tokens.aliasVar(e.variableData);
      if (v && e.variableField) out[e.variableField] = v;
    }
    return out;
  }

  textCss(n, cm = {}) {
    const f = n.fontName || {};
    const key = `${f.family}|${f.style}`;
    if (!this.fonts.has(key)) this.fonts.set(key, { family: f.family, style: f.style, weight: fontWeight(f.style), italic: /italic/i.test(f.style || ''), postscript: f.postscript || undefined });
    const css = typographyCss(n);
    if (!css['text-decoration']) {
      const deco = this.doc.styleRef(n.styleIdForText)?.textDecoration;
      if (deco && deco !== 'NONE') css['text-decoration'] = deco === 'STRIKETHROUGH' ? 'line-through' : 'underline';
      else if (!n._run) { const d = decorationOf(n, null); if (d) css['text-decoration'] = d; }
    }
    if (cm.FONT_SIZE) css['font-size'] = cm.FONT_SIZE;
    if (cm.LINE_HEIGHT) css['line-height'] = cm.LINE_HEIGHT;
    if (cm.LETTER_SPACING) css['letter-spacing'] = cm.LETTER_SPACING;
    const align = n.textAlignHorizontal;
    if (align && align !== 'LEFT') css['text-align'] = align === 'JUSTIFIED' ? 'justify' : align.toLowerCase();
    // auto-width text never wraps but keeps its line breaks ('nowrap' would turn them into spaces)
    if (n.textAutoResize === 'WIDTH_AND_HEIGHT') css['white-space'] = 'pre';
    else css['white-space'] = 'pre-wrap';
    if (n.textTruncation === 'ENDING') {
      if (n.maxLines > 1) Object.assign(css, { display: '-webkit-box', '-webkit-line-clamp': n.maxLines, '-webkit-box-orient': 'vertical', overflow: 'hidden' });
      else Object.assign(css, { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
    }
    if (n.textAlignVertical && n.textAlignVertical !== 'TOP' && n.textAutoResize !== 'WIDTH_AND_HEIGHT' && n.textAutoResize !== 'HEIGHT' && css.display === undefined) {
      Object.assign(css, { display: 'flex', 'flex-direction': 'column', 'justify-content': n.textAlignVertical === 'CENTER' ? 'center' : 'flex-end' });
    }
    if (n.paragraphSpacing) css['/* paragraph-spacing */'] = `${r2(n.paragraphSpacing)}px between paragraphs`;
    const st = this.doc.styleRef(n.styleIdForFill);
    const fills = ((st?.fillPaints?.length ? st.fillPaints : n.fillPaints) || []).filter(p => p.visible !== false);
    if (fills.length === 1 && fills[0].type === 'SOLID') {
      const c = this.paint(fills[0], n.size?.x, n.size?.y);
      css.color = st && !c.startsWith('var(') ? `var(${this.tokens.styleVar(st)}, ${c})` : c;
    } else if (fills.length) {
      css.background = fills.map(p => this.paint(p, n.size?.x || 1, n.size?.y || 1)).filter(Boolean).reverse().join(', ');
      css['-webkit-background-clip'] = 'text'; css['background-clip'] = 'text'; css.color = 'transparent';
    } else if (!n._run) css.color = 'transparent'; // no fill in Figma (e.g. outline-only text): not black
    // underline / strikethrough exactly where Figma drew it: offset below the baseline and thickness
    if (/underline|line-through/.test(css['text-decoration'] || '')) {
      const m = decorationMetrics(n, n._run ? n._runStyleID : null);
      if (m) {
        if (m.underline && css['text-underline-offset'] === undefined) css['text-underline-offset'] = `${r2(m.offset)}px`;
        if (css['text-decoration-thickness'] === undefined) css['text-decoration-thickness'] = `${r2(m.thickness)}px`;
        css['text-decoration-skip-ink'] = 'none'; // Figma draws decorations through descenders
      }
    }
    return css;
  }

  /** A style-override entry with the text / fill style it references resolved into plain fields. */
  runStyle(o) {
    const ts = this.doc.styleRef(o.styleIdForText), fs = this.doc.styleRef(o.styleIdForFill);
    const out = {};
    if (ts) for (const k of ['fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration', 'fontVariations', 'textUnderlineOffset', 'textDecorationThickness']) if (ts[k] !== undefined) out[k] = ts[k];
    if (fs?.fillPaints) out.fillPaints = fs.fillPaints;
    Object.assign(out, o);
    delete out.styleID;
    return { fields: out, textStyle: ts };
  }

  /** When one style override covers the whole text (e.g. a Link's underline), it is the node's style. */
  wholeTextStyle(n) {
    // a linked text style is the source of truth: the layer keeps a copy of its fields that can be stale
    // (e.g. a button label still "Bold" while its style, and Figma's own layout, are Regular)
    if (n.styleIdForText && this.doc.styleRef(n.styleIdForText)) {
      const { fields } = this.runStyle({ styleIdForText: n.styleIdForText });
      delete fields.styleIdForText;
      if (Object.keys(fields).some(k => JSON.stringify(fields[k]) !== JSON.stringify(n[k]))) n = { ...n, ...fields };
    }
    const td = n.textData, ids = td?.characterStyleIDs;
    if (!ids?.length || !td.styleOverrideTable?.length) return n;
    const len = [...(td.characters || '')].length;
    const sid = ids[0];
    if (!sid || ids.length < len || ids.some(x => x !== sid)) return n;
    const o = td.styleOverrideTable.find(e => e.styleID === sid);
    if (!o) return n;
    const { fields, textStyle } = this.runStyle(o);
    return { ...n, ...fields, _textStyle: textStyle || undefined };
  }

  textRuns(n) {
    const td = n.textData; const ids = td?.characterStyleIDs;
    if (!ids?.length || !td.styleOverrideTable?.length) return null;
    const table = new Map(td.styleOverrideTable.map(s => [s.styleID, s]));
    const chars = [...(td.characters || '')];
    const runs = []; let cur = null;
    chars.forEach((ch, i) => { const sid = ids[i] ?? 0; if (!cur || cur.sid !== sid) { cur = { sid, text: '' }; runs.push(cur); } cur.text += ch; });
    if (runs.length < 2) return null;
    const base = this.textCss(n);
    return runs.map(r => {
      const o = table.get(r.sid);
      if (!o) return { text: r.text };
      // an override entry may only reference a text style / fill style: resolve those
      const { fields, textStyle: ts } = this.runStyle(o);
      const merged = { ...n, ...fields, textAutoResize: 'HEIGHT', textAlignVertical: 'TOP', textTruncation: undefined, _run: true };
      const css = this.textCss(merged);
      const deco = decorationOf(n, r.sid);
      if (deco && !css['text-decoration']) css['text-decoration'] = deco;
      const diff = {};
      for (const [k, v] of Object.entries(css)) if (base[k] !== v && !k.startsWith('/*') && k !== 'white-space' && k !== 'display') diff[k] = v;
      if (!deco && base['text-decoration'] && !css['text-decoration'] && !o.textDecoration) diff['text-decoration'] = 'none';
      if (o.hyperlink?.url) diff['/* link */'] = o.hyperlink.url;
      if (ts) diff['/* text style */'] = ts.name;
      return { text: r.text, css: diff };
    });
  }

  interactionsOf(n) { return describeInteractions(this.doc, n); }

  // ---- classification
  isIcon(n) {
    if (!['FRAME', 'INSTANCE', 'SYMBOL', 'GROUP', 'BOOLEAN_OPERATION'].includes(n.type) || !n.size) return false;
    if (n.size.x > this.iconMaxSize || n.size.y > this.iconMaxSize) return false;
    const kidsOf = m => m.type === 'INSTANCE' ? this.doc.children(this.doc.node(gid(m.overriddenSymbolID || m.symbolData?.symbolID)) || {}) : this.doc.children(m);
    if (n.type !== 'BOOLEAN_OPERATION' && this.isControl(n, kidsOf(n).filter(c => c.visible !== false))) return false;
    let ok = true, any = false, count = 0;
    const walk = (m, depth) => {
      if (!ok || depth > 8) return;
      const kids = kidsOf(m);
      for (const c of kids) {
        if (++count > 200) { ok = false; return; }
        if (c.type === 'TEXT') { ok = false; return; }
        if ((c.fillPaints || []).some(p => p.type === 'IMAGE' && p.visible !== false)) { ok = false; return; }
        if (VECTORISH.has(c.type) || c.type === 'ELLIPSE' || c.type === 'ROUNDED_RECTANGLE' || c.type === 'RECTANGLE') any = true;
        walk(c, depth + 1);
      }
    };
    if (n.type === 'INSTANCE' && !n.symbolData) return false;
    walk(n, 0);
    return ok && any;
  }
  /**
   * A small container that is a control around icons rather than an icon: kept as a box (its icons are still
   * exported as SVGs), so its background, border and icon can be styled separately (hover, pressed), as
   * Figma's own code does. One of:
   *  - it paints something itself: a visible fill, stroke or effect (a round arrow button, an icon button);
   *  - auto layout laying out two or more things (a row of icons);
   *  - a plain frame/group whose bottom layer is a filled shape covering it, with content on top (a social
   *    button: a circle behind a logo). Not for components: an icon drawn as a circle plus a glyph stays one.
   */
  isControl(n, kids) {
    const shows = p => p.visible !== false && (p.opacity ?? 1) > 0 && (p.type !== 'SOLID' || (p.color?.a ?? 1) > 0);
    if ((n.fillPaints || []).some(shows)) return true;
    if ((n.strokePaints || []).some(shows) && Math.max(...this.strokeSides(n).sides) > 0) return true;
    if ((n.effects || []).some(e => e.visible !== false)) return true;
    if (n.stackMode && n.stackMode !== 'NONE' && kids.length >= 2) return true;
    // an interactive component whose other states paint a box (an icon button, transparent at rest, with a
    // hover background): kept as a box too, so the state's background, padding and radius have an element
    if (n.type === 'INSTANCE' && this.paintsInOtherState(n)) return true;
    // a plain frame / group around one plain shape that covers it (a colour swatch): the shape itself,
    // drawn with CSS like a bare shape would be
    if ((n.type === 'FRAME' || n.type === 'GROUP') && kids.length === 1) {
      const k = kids[0];
      const covers = k.size && k.size.x >= n.size.x - 1 && k.size.y >= n.size.y - 1;
      const plain = ['ELLIPSE', 'RECTANGLE', 'ROUNDED_RECTANGLE'].includes(k.type) && !k.arcData?.innerRadius && (k.arcData ? Math.abs((k.arcData.endingAngle ?? 0) - (k.arcData.startingAngle ?? 0)) >= 2 * Math.PI - 1e-3 || (k.arcData.endingAngle === undefined) : true);
      const paints = (k.fillPaints || []).some(p => shows(p) && p.type !== 'IMAGE') || ((k.strokePaints || []).some(shows) && Math.max(...this.strokeSides(k).sides) > 0);
      if (covers && plain && paints && !k.mask && !(k.effects || []).some(e => e.visible !== false && /BLUR/.test(e.type))) return true;
    }
    if ((n.type === 'FRAME' || n.type === 'GROUP') && kids.length >= 2) {
      const bg = kids[0];
      const covers = bg.size && bg.size.x >= n.size.x - 1 && bg.size.y >= n.size.y - 1;
      if (covers && ['ELLIPSE', 'RECTANGLE', 'ROUNDED_RECTANGLE'].includes(bg.type) && (bg.fillPaints || []).some(shows)) return true;
    }
    return false;
  }
  paintsInOtherState(n) {
    const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
    const set = sym && this.doc.componentSet(sym);
    if (!set) return false;
    const variants = this.doc.children(set).filter(v => v.type === 'SYMBOL');
    // only components with prototype states (hover / press / click between variants)
    if (!variants.some(v => v.prototypeInteractions?.length)) return false;
    const shows = p => p.visible !== false && (p.opacity ?? 1) > 0 && (p.type !== 'SOLID' || (p.color?.a ?? 1) > 0);
    const same = v => Math.abs(v.size.x - sym.size.x) < 0.5 && Math.abs(v.size.y - sym.size.y) < 0.5;
    return variants.some(v => v !== sym && same(v) && ((v.fillPaints || []).some(shows) || ((v.strokePaints || []).some(shows) && Math.max(...this.strokeSides(v).sides) > 0) || (v.effects || []).some(e => e.visible !== false)));
  }
  singleImage(n, kids) {
    if (kids.length) return null;
    const fills = (n.fillPaints || []).filter(p => p.visible !== false);
    return fills.length === 1 && fills[0].type === 'IMAGE' && fills[0].image?.hash ? fills[0] : null;
  }

  /**
   * An instance's own properties. The instance layer stores copies of its component's properties;
   * when the instance was swapped to another component/variant (override or instance-swap property),
   * those copies are stale and the new component's values apply, unless an override set them.
   */
  instanceNode(raw, n, sym) {
    if (!sym || n.type !== 'INSTANCE') return n;
    const swapped = gid(raw.symbolData?.symbolID) !== idOf(sym);
    let out = n;
    for (const k of INSTANCE_SELF) {
      // An instance layer carries its own copy of every property (a missing field means the default,
      // e.g. no padding). Only after a swap are the fields no override set stale copies of the old component.
      if (!swapped || n._overridden?.has(k)) continue;
      if (out === n) out = { ...n };
      if (sym[k] === undefined) delete out[k]; else out[k] = sym[k];
    }
    return out;
  }

  /** Main solid color of an icon / vector (most-used visible fill or stroke among its layers). */
  iconColor(raw, ctx) {
    const counts = new Map();
    let budget = 400;
    const visit = (r, c) => {
      if (budget-- <= 0) return;
      let n = this.applyContext(r, c);
      if (n.visible === false || (n.opacity ?? 1) === 0) return;
      let kids = this.doc.children(r), cc = c;
      if (n.type === 'INSTANCE') {
        const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
        if (sym) { n = this.instanceNode(r, n, sym); cc = this.enterInstance(r, n, sym, c).childCtx; kids = this.doc.children(sym); }
      }
      const leaf = VECTORISH.has(n.type) || ['ELLIPSE', 'RECTANGLE', 'TEXT'].includes(n.type);
      if (leaf) for (const p of [...(n.fillPaints || []), ...(n.strokeWeight > 0 ? n.strokePaints || [] : [])]) {
        if (p.visible === false || p.type !== 'SOLID' || (p.opacity ?? 1) === 0) continue;
        const col = (p.colorVar && this.tokens.aliasVar(p.colorVar)) || cssColor(p.color, p.opacity ?? 1);
        counts.set(col, (counts.get(col) || 0) + 1);
      }
      if (n.type !== 'BOOLEAN_OPERATION') for (const k of kids) visit(k, cc);
    };
    visit(raw, ctx);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }

  /** Context for descending into an instance's component children. */
  /** Context for building a component on its own: its properties at their default values. */
  componentCtx(sym) {
    const { props } = this.enterInstance(sym, {}, sym, { levels: [], props: new Map() });
    return { levels: [], props, explicit: new Set() };
  }

  enterInstance(raw, n, sym, ctx) {
    const set = this.doc.componentSet(sym);
    const props = new Map(ctx.props);
    // Property definitions live on the component set (or a standalone component). Each variant
    // re-declares them under its own ids ({ id, parentPropDefId }), and the layers inside a variant
    // reference those variant-local ids, while instances assign values by the set-level id.
    const setDefs = new Map(((set || sym).componentPropDefs || []).map(d => [gid(d.id), d]));
    // variant-local id <-> set-level id; assignments may use either
    const twin = new Map();
    for (const d of sym.componentPropDefs || []) if (d.parentPropDefId) { twin.set(gid(d.id), gid(d.parentPropDefId)); twin.set(gid(d.parentPropDefId), gid(d.id)); }
    // definition (name, type, default) for an id, whichever side of the twin pair holds it
    const defOf = id => {
      const own = setDefs.get(id) || (sym.componentPropDefs || []).find(d => gid(d.id) === id);
      const other = twin.has(id) ? setDefs.get(twin.get(id)) || (sym.componentPropDefs || []).find(d => gid(d.id) === twin.get(id)) : null;
      return { name: own?.name || other?.name, type: own?.type || other?.type, value: this.doc.propValue(own) || this.doc.propValue(other) };
    };
    const explicit = new Set(ctx.explicit || []);
    const put = (id, v, isExplicit) => {
      for (const k of twin.has(id) ? [id, twin.get(id)] : [id]) { props.set(k, v); if (isExplicit) explicit.add(k); else explicit.delete(k); }
    };
    const ids = new Set([...setDefs.keys(), ...(sym.componentPropDefs || []).map(d => gid(d.id))]);
    for (const id of ids) { const d = defOf(id); if (d.type !== 'VARIANT' && d.value) put(id, d.value, false); }
    const assigned = {}, swaps = [];
    for (const a of n.componentPropAssignments || []) {
      const v = this.doc.propValue(a);
      if (!v) continue;
      const id = gid(a.defID);
      put(id, v, true);
      const name = defOf(id).name;
      if (name) assigned[name.replace(/#.*$/, '')] = v.textValue?.characters ?? v.boolValue ?? (v.guidValue ? this.doc.componentName(this.doc.node(gid(v.guidValue)) || {}) || gid(v.guidValue) : undefined);
      if (name && v.guidValue) swaps.push(name.replace(/#.*$/, '')); // an instance-swap property (an icon slot)
    }
    Object.defineProperty(assigned, '_swaps', { value: swaps, enumerable: false });
    const instKey = keyOf(raw);
    // ids follow Figma's instance paths: I<instance id>;<override key>;…
    const childCtx = { levels: [...ctx.levels.map(l => ({ map: l.map, prefix: [...l.prefix, instKey] })), { map: this.overrideMap(n), prefix: [] }], props, explicit, idPrefix: ctx.idPrefix ? `${ctx.idPrefix};${instKey}` : `I${idOf(raw)}` };
    return { props, assigned, childCtx };
  }

  /**
   * Expand a subtree into plain nodes with every instance override / component property applied,
   * registered temporarily in the deck so openfig's SVG renderer draws what Figma shows.
   * Returns { root, cleanup }.
   */
  materialize(raw, ctx = { levels: [], props: new Map() }) {
    const deck = this.doc.deck, keys = [];
    const visit = (r, c, parentGuid, idx, isRoot) => {
      const n = this.applyContext(r, c);
      if (n.visible === false && !isRoot) return null;
      const guid = { sessionID: 999999990, localID: ++Converter.seq };
      const copy = { ...n, guid, visible: true, parentIndex: { guid: parentGuid || guid, position: String(idx).padStart(6, '0') }, _fid: c.idPrefix ? `${c.idPrefix};${keyOf(r)}` : idOf(r) };
      let kids = this.doc.children(r), cc = c;
      if (n.type === 'INSTANCE') {
        const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
        if (sym) {
          cc = this.enterInstance(r, n, sym, c).childCtx;
          kids = this.doc.children(sym);
          // the instance's own fields as instanceNode resolves them (a swapped variant's radius, fills…):
          // drop the copies left on the instance first, so a field the new variant doesn't set stays unset
          const inst = this.instanceNode(r, n, sym);
          for (const k of INSTANCE_SELF) if (!(k in inst)) delete copy[k];
          Object.assign(copy, inst, { guid, visible: true, parentIndex: copy.parentIndex, _fid: copy._fid });
          copy.type = 'FRAME';
          copy._instance = true; // drawn as a frame; still a component use (verification counts it as one)
          delete copy.symbolData; delete copy.derivedSymbolData;
        }
      }
      const list = [];
      for (const k of kids) { const m = visit(k, cc, guid, list.length, false); if (m) list.push(m); }
      const key = gid(guid);
      deck.childrenMap.set(key, list); deck.nodeMap.set(key, copy); keys.push(key);
      return copy;
    };
    const root = visit(raw, ctx, raw.parentIndex?.guid, 0, true);
    return { root, cleanup: () => { for (const k of keys) { deck.childrenMap.delete(k); deck.nodeMap.delete(k); } } };
  }

  // ---- tree
  build(raw, parent = null, ctx = { levels: [], props: new Map() }, isRoot = true, index = 0) {
    if (raw.phase === 'REMOVED') return null;
    let n0 = this.applyContext(raw, ctx);
    if (n0.visible === false) { this.stats.hidden++; return null; }
    // Figma leaves out of the layout a layer it couldn't size (NaN in its derived data), and a boolean
    // shape or group whose children are all hidden: draws nothing, takes no space
    if (n0._noLayout || ((n0.type === 'BOOLEAN_OPERATION' || n0.type === 'GROUP') && this.doc.children(raw).length && this.doc.children(raw).every(k => this.applyContext(k, ctx).visible === false))) { this.stats.hidden++; return null; }
    const symForBox = n0.type === 'INSTANCE' ? this.doc.node(gid(n0.overriddenSymbolID || n0.symbolData?.symbolID)) : null;
    n0 = this.instanceNode(raw, n0, symForBox);
    if (n0.type === 'TEXT') n0 = this.wholeTextStyle(n0);
    const n = index ? { ...n0, _index: index } : n0;
    this.stats.nodes++;
    const spec = { id: ctx.idPrefix ? `${ctx.idPrefix};${keyOf(raw)}` : idOf(raw), name: n.name, type: n.type };
    // where Figma placed this layer in its parent (its rotated bounding box), for exact flow positions
    Object.defineProperty(spec, '_fig', { value: figBox(n), enumerable: false });
    // the layer's override key: the same in the component and in every instance of it, whatever it's named
    Object.defineProperty(spec, '_key', { value: keyOf(raw), enumerable: false });
    spec.box = this.boxCss(n, parent, isRoot, this.doc.children(symForBox || raw));
    spec.style = this.styleCss(n);
    const st = n._textStyle || this.doc.styleRef(n.styleIdForText);
    if (n.type === 'TEXT') {
      this.stats.text++;
      spec.text = n.textData?.characters ?? '';
      const runs = this.textRuns(n); if (runs) spec.runs = runs;
      if (st) spec.textStyle = { name: st.name, className: this.tokens.textClass(st) };
      if (n.hyperlink?.url) spec.href = n.hyperlink.url;
      const ink = this.textInk(n);
      if (ink && Math.abs(ink.width - fin(n.size?.x)) > 1) spec.textInk = ink;
    }
    // instances inherit the main component's prototype interactions unless they override them
    const ix = this.interactionsOf(n.type === 'INSTANCE' && !n.prototypeInteractions?.length && symForBox ? symForBox : n);
    if (n.scrollBehavior === 'FIXED_WHEN_CHILD_OF_SCROLLING_FRAME') spec.scroll = 'fixed';
    else if (n.scrollBehavior === 'STICKY_SCROLLS') spec.scroll = 'sticky';
    if (ix) { spec.interactions = ix; this.interactions.push({ node: spec, from: n, list: ix }); }
    // explicit variable modes (a frame set to Dark, …) -> data-<collection>="<mode>" (see tokens.css)
    for (const e of n.variableModeBySetMap?.entries || []) {
      const set = this.doc.variableSet(e.variableSetID);
      const mode = set?.variableSetModes?.find(m => gid(m.id) === gid(e.variableModeID));
      if (set && mode) (spec.modes ||= {})[slug(set.name) || 'mode'] = slug(mode.name);
    }
    if (n.horizontalConstraint || n.verticalConstraint) spec.constraints = { h: n.horizontalConstraint || 'MIN', v: n.verticalConstraint || 'MIN' };
    if (n.exportSettings?.length) spec.exportSettings = n.exportSettings.map(e => `${e.imageType}${e.constraint?.value && e.constraint.value !== 1 ? '@' + e.constraint.value + 'x' : ''}`);

    let kids = this.doc.children(raw);
    let childCtx = ctx, layoutParent = n;
    if (n.type === 'INSTANCE') {
      this.stats.instances++;
      const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
      if (sym) {
        const set = this.doc.componentSet(sym);
        const name = this.doc.componentName(sym);
        const variant = this.doc.variantProps(sym);
        spec.component = { name, id: idOf(set || sym), variant: variant || undefined };
        const { props, assigned, childCtx: cc } = this.enterInstance(raw, n, sym, ctx);
        if (Object.keys(assigned).length) spec.component.props = assigned;
        const key = idOf(sym);
        if (!this.components.has(key)) this.components.set(key, { name, setId: set ? idOf(set) : undefined, symbolId: key, variant: variant || undefined, uses: 0, description: (set || sym).symbolDescription || undefined });
        this.components.get(key).uses++;
        // what this use changes compared with the component (a hint for props: a change many uses share)
        if (!ctx.levels.length) {
          const changes = this.instanceChanges(n, sym);
          if (changes.length) {
            const lines = new Map();
            for (const c of changes) { const k = `${c.layer}\u0000${c.what.join(', ')}`; lines.set(k, (lines.get(k) || 0) + 1); }
            spec.component.changes = [...lines].map(([k, count]) => { const [layer, what] = k.split('\u0000'); return `${layer}${count > 1 ? ` ×${count}` : ''}: ${what}`; });
            const agg = (this.components.get(key).changes ||= {});
            const kinds = new Set();
            for (const c of changes) for (const w of c.what) kinds.add(`${c.layer}: ${w.replace(/^(text) ".*"$|^(fill|stroke|effect|text style) → .*$|^(swapped to) .*$|^(opacity) .*$/, (x, a, b, c2, d) => a || b || (c2 ? 'swapped' : d))}`);
            for (const kind of kinds) {
              const e = (agg[kind] ||= { count: 0, ids: [] });
              e.count++; if (e.ids.length < 3) e.ids.push(spec.id);
            }
          }
        }
        // the instances as used in this frame (variant states leave out layers hidden in all of them)
        ((this.instanceSpecs ||= new Map()).get(key) || this.instanceSpecs.set(key, []).get(key)).push(spec);
        kids = this.doc.children(sym);
        childCtx = cc;
        layoutParent = n;
      } else spec.component = { name: '(missing component)', id: gid(n.symbolData?.symbolID) };
    }
    // leaf assets
    const hasMask = kids.some(k => k.mask);
    if (VECTORISH.has(n.type) || (!isRoot && this.isIcon(n))) {
      this.stats.vectors++;
      const label = spec.component?.name && !AUTO_NAME.test(spec.component.name) ? spec.component.name : (AUTO_NAME.test(n.name) ? n.type.toLowerCase() : n.name);
      const pureInstance = n.type === 'INSTANCE' && !n.symbolData?.symbolOverrides?.length && !n.componentPropAssignments?.length && !ctx.levels.length && !ctx.props?.size;
      // Rotated/flipped icons and lines: bake the rotation into the SVG and size the <img> to the
      // rotated bounding box, which is what the layer occupies in Figma's layout (CSS transforms don't
      // take part in layout, so a vertical divider would otherwise push its siblings).
      const bake = !isRoot && rotatedBox(n);
      if (bake) {
        delete spec.box.transform; delete spec.box['transform-origin'];
        if (spec.box.position === 'absolute') { spec.box.left = `${r2(bake.x)}px`; spec.box.top = `${r2(bake.y)}px`; }
        for (const [dim, k, m1, m2] of [['w', 'width', 'margin-left', 'margin-right'], ['h', 'height', 'margin-top', 'margin-bottom']]) {
          spec.box[k] = `${r2(bake[dim] + 2 * bake.pad[dim])}px`;
          if (bake.pad[dim]) { spec.box[m1] = `-${r2(bake.pad[dim])}px`; spec.box[m2] = `-${r2(bake.pad[dim])}px`; }
        }
      }
      spec.asset = this.assets.svg(n, pureInstance && !bake ? `sym:${spec.component.id}:${r2(n.size.x)}x${r2(n.size.y)}` : `node:${spec.id}:${ctx.levels.length}`, label, { raw, ctx, conv: this, bake: bake || undefined });
      spec.assetKind = 'svg';
      // a straight line: say what it draws (the image is as thick as its stroke, centred on Figma's line)
      const lineStrokes = n.type === 'LINE' ? (n.strokePaints || []).filter(p => p.visible !== false && (p.opacity ?? 1) > 0) : [];
      if (lineStrokes.length === 1 && lineStrokes[0].type === 'SOLID' && n.strokeWeight > 0 && (!bake || Math.min(bake.w, bake.h) < 0.01 || bake.w <= n.strokeWeight + 0.01 || bake.h <= n.strokeWeight + 0.01)) {
        let c = this.paint(lineStrokes[0], n.size?.x || 0, n.size?.y || 0);
        const st = this.doc.styleRef(n.styleIdForStrokeFill);
        if (st && !c.startsWith('var(')) c = `var(${this.tokens.styleVar(st)}, ${c})`;
        const along = bake && bake.h > bake.w ? 'vertical' : 'horizontal';
        const where = n.strokeAlign === 'INSIDE' ? 'below / right of' : n.strokeAlign === 'OUTSIDE' ? 'above / left of' : 'centred on';
        spec.line = `${r2(n.strokeWeight)}px ${n.dashPattern?.length ? 'dashed' : 'solid'} ${c}: a ${along} line, the stroke ${where} Figma's line position`;
      }
      // the SVG draws the layer's own fills/strokes/effects: on the <img> they would paint a box behind it;
      // and its content is inside the image: auto-layout padding on the <img> would only grow it
      for (const k of Object.keys(spec.style)) if (/^(background|outline|outline-offset|border.*|box-shadow|color|display|gap|row-gap|column-gap|padding.*|flex-direction|flex-wrap|justify-content|align-items|align-content|overflow)$/.test(k)) delete spec.style[k];
      const ic = this.iconColor(raw, ctx);
      if (ic) spec.iconColor = ic;
      return spec;
    }
    if (hasMask && !isRoot) {
      spec.asset = this.assets.raster(n, AUTO_NAME.test(n.name) ? 'masked-group' : n.name, { raw, ctx, conv: this });
      spec.assetKind = 'png';
      spec.note = 'mask group rendered to PNG';
      return spec;
    }
    const img = n.type !== 'TEXT' && !isRoot && this.singleImage(n, kids);
    // a cropped image stays a background (exact size/position); others become <img> with object-fit
    if (img && !imageCrop(img, n.size?.x, n.size?.y)) { spec.image = { src: spec.style.background?.match(/url\(([^)]+)\)/)?.[1], fit: { FILL: 'cover', FIT: 'contain', TILE: 'none', STRETCH: 'fill' }[img.imageScaleMode] || 'cover', alt: img.altText || undefined }; delete spec.style.background; }
    const children = [];
    let flow = 0; // position among rendered in-flow siblings (negative gaps become margins on all but the first)
    for (const k of kids) {
      const c = this.build(k, layoutParent, childCtx, false, flow);
      if (c) { children.push(c); if (c.box?.position !== 'absolute') flow++; }
    }
    if (alignToFigma(layoutParent, children) === 'overflow' && spec.style) spec.style['/* layout */'] = "the content is longer than this box: Figma's space-between then overlaps the items, the first at the start and the last ending at the end; the negative margin reproduces that (e.g. the last item pinned to the end)";
    if (children.length) spec.children = children;
    return spec;
  }
}

// ---------------------------------------------------------------- interactive states (see interactions.mjs)
export function variantStates(doc, converter) { return variantStatesImpl(doc, converter, Converter); }
export { animationLoops, flattenStyles };
