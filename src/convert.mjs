// Node tree -> design spec (CSS per node, components, interactions, assets).
import { cssColor, gid, idOf, r2, hex, slug, sniffExt, fontWeight, NULL_GUID } from './util.mjs';
import { TokenRegistry, effectsCss, typographyCss } from './tokens.mjs';
import { describeInteractions, variantStates as variantStatesImpl, animationLoops, flattenStyles } from './interactions.mjs';

const VECTORISH = new Set(['VECTOR', 'STAR', 'LINE', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION']);
const CONTAINERS = new Set(['FRAME', 'SYMBOL', 'INSTANCE', 'SECTION', 'GROUP']);
export const AUTO_NAME = /^(frame|group|rectangle|ellipse|vector|line|star|polygon|union|subtract|intersect|exclude|mask group|component|instance|image|layer|property 1=.*)( \d+)?$/i;

// ---------------------------------------------------------------- paints
function invert(t) {
  const det = t.m00 * t.m11 - t.m01 * t.m10 || 1e-9;
  const a = t.m11 / det, b = -t.m01 / det, c = -t.m10 / det, d = t.m00 / det;
  return { a, b, c, d, tx: -(a * t.m02 + b * t.m12), ty: -(c * t.m02 + d * t.m12) };
}
const apply = (i, x, y) => [i.a * x + i.b * y + i.tx, i.c * x + i.d * y + i.ty];

function stopColor(s, p, reg) { return (reg && s.colorVar && reg.aliasVar(s.colorVar)) || cssColor(s.color, p.opacity ?? 1); }

function gradientCss(p, w, h, reg) {
  const t = p.transform || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const inv = invert(t);
  const stopsSrc = (p.stopsVar?.length ? p.stopsVar : p.stops) || [];
  if (p.type === 'GRADIENT_LINEAR') {
    const [x0, y0] = apply(inv, 0, 0.5), [x1, y1] = apply(inv, 1, 0.5);
    const sx = x0 * w, sy = y0 * h, ex = x1 * w, ey = y1 * h;
    const angle = Math.atan2(ex - sx, -(ey - sy));
    const deg = ((angle * 180 / Math.PI) % 360 + 360) % 360;
    const L = Math.abs(w * Math.sin(angle)) + Math.abs(h * Math.cos(angle)) || 1;
    const dir = [Math.sin(angle), -Math.cos(angle)];
    const proj = (x, y) => ((x - w / 2) * dir[0] + (y - h / 2) * dir[1]) / L + 0.5;
    const t0 = proj(sx, sy), t1 = proj(ex, ey);
    const stops = stopsSrc.map(s => `${stopColor(s, p, reg)} ${r2((t0 + s.position * (t1 - t0)) * 100)}%`).join(', ');
    return `linear-gradient(${Math.round(deg)}deg, ${stops})`;
  }
  const [cx, cy] = apply(inv, 0.5, 0.5);
  const stops = stopsSrc.map(s => `${stopColor(s, p, reg)} ${r2(s.position * 100)}%`).join(', ');
  if (p.type === 'GRADIENT_RADIAL' || p.type === 'GRADIENT_DIAMOND') {
    const [rx1, ry1] = apply(inv, 1, 0.5), [rx2, ry2] = apply(inv, 0.5, 1);
    const rx = Math.hypot((rx1 - cx) * w, (ry1 - cy) * h), ry = Math.hypot((rx2 - cx) * w, (ry2 - cy) * h);
    return `radial-gradient(${r2(rx)}px ${r2(ry)}px at ${r2(cx * 100)}% ${r2(cy * 100)}%, ${stops})`;
  }
  if (p.type === 'GRADIENT_ANGULAR') {
    const [ax, ay] = apply(inv, 1, 0.5);
    const from = Math.round((Math.atan2((ax - cx) * w, -(ay - cy) * h) * 180 / Math.PI + 360) % 360);
    return `conic-gradient(from ${from}deg at ${r2(cx * 100)}% ${r2(cy * 100)}%, ${stops})`;
  }
  return `/* ${p.type} */`;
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
    this.pinTextBoxes = !!opts.pinTextBoxes;
  }

  // ---- overrides & component properties
  overrideMap(inst) {
    const m = new Map();
    for (const o of inst.derivedSymbolData || []) { const k = o.guidPath?.guids?.map(gid).join('/'); if (k) m.set(k, o); }
    for (const o of inst.symbolData?.symbolOverrides || []) {
      const k = o.guidPath?.guids?.map(gid).join('/'); if (!k) continue;
      m.set(k, { ...(m.get(k) || {}), ...o });
    }
    return m;
  }
  applyContext(raw, ctx) {
    let n = raw;
    if (ctx.levels.length) {
      const key = raw.overrideKey && raw.overrideKey.sessionID !== NULL_GUID ? gid(raw.overrideKey) : idOf(raw);
      for (let i = ctx.levels.length - 1; i >= 0; i--) { // innermost first, outermost wins
        const { map, prefix } = ctx.levels[i];
        const o = map.get([...prefix, key].join('/'));
        if (o) { n = n === raw ? { ...raw } : n; for (const [k, v] of Object.entries(o)) if (k !== 'guidPath' && k !== 'guid' && k !== 'parentIndex' && k !== 'overrideKey') n[k] = v; }
      }
    }
    if (raw.componentPropRefs?.length && ctx.props.size) {
      for (const ref of raw.componentPropRefs) {
        if (ref.isDeleted) continue;
        const v = ctx.props.get(gid(ref.defID)); if (!v) continue;
        n = n === raw ? { ...raw } : n;
        if (ref.componentPropNodeField === 'VISIBLE' && v.boolValue !== undefined) n.visible = v.boolValue;
        else if (ref.componentPropNodeField === 'TEXT_DATA' && v.textValue) n.textData = v.textValue;
        else if (ref.componentPropNodeField === 'OVERRIDDEN_SYMBOL_ID' && v.guidValue) n.overriddenSymbolID = v.guidValue;
      }
    }
    return n;
  }

  // ---- css
  fill(n, w, h) {
    const paints = (n.fillPaints || []).filter(p => p.visible !== false && (p.opacity ?? 1) > 0);
    if (!paints.length) return null;
    const layers = paints.map(p => this.paint(p, w, h)).filter(Boolean).reverse();
    return layers.join(', ');
  }
  paint(p, w, h) {
    if (p.type === 'SOLID') return (p.colorVar && this.tokens.aliasVar(p.colorVar)) || cssColor(p.color, p.opacity ?? 1);
    if (p.type?.startsWith('GRADIENT')) return gradientCss(p, w, h, this.tokens);
    if (p.type === 'IMAGE' && p.image?.hash) {
      this.stats.images++;
      const url = this.assets.image(p);
      const fit = { FILL: 'cover', FIT: 'contain', STRETCH: '100% 100%' }[p.imageScaleMode];
      if (p.imageScaleMode === 'TILE') return `url(${url}) 0 0 / ${r2((p.originalImageWidth || 100) * (p.scale || 1))}px repeat`;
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
    if (!isRoot && !inFlow) { css.position = 'absolute'; css.left = `${r2(t.m02)}px`; css.top = `${r2(t.m12)}px`; }
    if (!isRoot) {
      const isIdentity = Math.abs(t.m00 - 1) < 1e-4 && Math.abs(t.m11 - 1) < 1e-4 && Math.abs(t.m01) < 1e-4 && Math.abs(t.m10) < 1e-4;
      if (!isIdentity) {
        const rot = Math.atan2(t.m10, t.m00), det = t.m00 * t.m11 - t.m01 * t.m10;
        css.transform = det > 0 && Math.abs(Math.hypot(t.m00, t.m10) - 1) < 1e-3 ? `rotate(${r2(rot * 180 / Math.PI)}deg)` : `matrix(${[t.m00, t.m10, t.m01, t.m11, 0, 0].map(v => r2(v)).join(', ')})`;
        css['transform-origin'] = '0 0';
      }
    }
    // every in-flow element is a containing block for its absolutely-positioned children
    if (inFlow) css.position = 'relative';
    const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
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
    }
    if (n.type === 'TEXT') { hugW = n.textAutoResize === 'WIDTH_AND_HEIGHT'; hugH = n.textAutoResize === 'WIDTH_AND_HEIGHT' || n.textAutoResize === 'HEIGHT'; }
    // pinTextBoxes: size text boxes exactly as Figma measured them (font-independent layout; used by the fidelity test)
    if (n.type === 'TEXT' && this.pinTextBoxes) { hugW = false; hugH = false; }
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
    if (inFlow && parent.stackSpacing < 0 && n._index > 0) css[horizontalParent ? 'margin-left' : 'margin-top'] = `${r2(parent.stackSpacing)}px`;
    if (Object.keys(css).length && css['flex-shrink'] === undefined) delete css['flex-shrink'];
    return css;
  }

  styleCss(n) {
    const css = {};
    const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
    const cm = this.consumption(n);
    if (n.stackMode && n.stackMode !== 'NONE') {
      if (n.stackMode === 'GRID') css.display = 'grid';
      else { css.display = 'flex'; if (n.stackMode === 'VERTICAL') css['flex-direction'] = 'column'; }
      if (n.stackReverseZIndex) css['/* z-order */'] = 'first child on top';
      const sp = n.stackSpacing || 0;
      const between = /^SPACE_/.test(n.stackPrimaryAlignItems || '');
      if (sp > 0 && !between) css.gap = cm.STACK_SPACING || `${r2(sp)}px`;
      if (n.stackWrap === 'WRAP') { css['flex-wrap'] = 'wrap'; if (n.stackCounterSpacing) css['row-gap'] = cm.STACK_COUNTER_SPACING || `${r2(n.stackCounterSpacing)}px`; }
      const pl = n.stackHorizontalPadding ?? 0, pt = n.stackVerticalPadding ?? 0, pr = n.stackPaddingRight ?? pl, pb = n.stackPaddingBottom ?? pt;
      if (pt || pr || pb || pl) css.padding = [cm.STACK_PADDING_TOP || `${r2(pt)}px`, cm.STACK_PADDING_RIGHT || `${r2(pr)}px`, cm.STACK_PADDING_BOTTOM || `${r2(pb)}px`, cm.STACK_PADDING_LEFT || `${r2(pl)}px`].join(' ');
      const jc = { MIN: null, CENTER: 'center', MAX: 'flex-end', SPACE_EVENLY: 'space-between', SPACE_BETWEEN: 'space-between', SPACE_AROUND: 'space-around', SPACE_EVENLY_CSS: 'space-evenly' }[n.stackPrimaryAlignItems];
      const ai = { MIN: 'flex-start', CENTER: 'center', MAX: 'flex-end', BASELINE: 'baseline' }[n.stackCounterAlignItems || 'MIN'];
      if (jc) css['justify-content'] = jc;
      css['align-items'] = ai;
    }
    if (n.type !== 'TEXT') {
      const bg = this.fill(n, w, h);
      if (bg) {
        const st = this.doc.styleRef(n.styleIdForFill);
        css.background = st && this.isSolidOnly(n) && !bg.startsWith('var(') ? `var(${this.tokens.styleVar(st)}, ${bg})` : bg;
      }
    }
    // strokes
    const strokes = (n.strokePaints || []).filter(p => p.visible !== false);
    if (strokes.length && n.strokeWeight > 0 && !VECTORISH.has(n.type) && n.type !== 'TEXT') {
      let c = this.paint(strokes[0], w, h) || 'currentColor';
      if (c.includes('gradient(')) { css['/* stroke */'] = `gradient stroke: ${c}`; c = cssColor(strokes[0].stops?.[0]?.color || { r: 0, g: 0, b: 0, a: 1 }); }
      const st = this.doc.styleRef(n.styleIdForStrokeFill);
      if (st && !c.startsWith('var(')) c = `var(${this.tokens.styleVar(st)}, ${c})`;
      const style = n.dashPattern?.length ? 'dashed' : 'solid';
      const sw = cm.STROKE_WEIGHT || `${r2(n.strokeWeight)}px`;
      if (n.borderStrokeWeightsIndependent) {
        for (const s of ['Top', 'Right', 'Bottom', 'Left']) { const bw = n[`border${s}Weight`]; if (bw) css[`border-${s.toLowerCase()}`] = `${r2(bw)}px ${style} ${c}`; }
      } else {
        // Figma strokes never affect layout -> outline (inside: negative offset) instead of border
        css.outline = `${sw} ${style} ${c}`;
        const off = n.strokeAlign === 'OUTSIDE' ? 0 : n.strokeAlign === 'CENTER' ? n.strokeWeight / 2 : n.strokeWeight;
        if (off) css['outline-offset'] = `-${r2(off)}px`;
      }
    }
    // radius
    if (n.type === 'ELLIPSE') css['border-radius'] = '50%';
    else if (n.rectangleCornerRadiiIndependent) {
      const v = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(k => n[`rectangle${k}CornerRadius`] ?? 0);
      if (v.some(Boolean)) css['border-radius'] = v.map(x => `${r2(x)}px`).join(' ');
    } else if (n.cornerRadius) css['border-radius'] = cm.CORNER_RADIUS || `${r2(n.cornerRadius)}px`;
    if (n.opacity != null && n.opacity < 1) css.opacity = cm.OPACITY || r2(n.opacity);
    if (n.blendMode && !['NORMAL', 'PASS_THROUGH'].includes(n.blendMode)) css['mix-blend-mode'] = n.blendMode.toLowerCase().replace(/_/g, '-').replace('linear-burn', 'color-burn').replace('linear-dodge', 'color-dodge');
    const fx = effectsCss(n.effects, this.tokens);
    const est = this.doc.styleRef(n.styleIdForEffect);
    if (fx['box-shadow'] && est) fx['box-shadow'] = `var(${this.tokens.styleVar(est)}, ${fx['box-shadow']})`;
    if (n.type === 'TEXT' && fx['box-shadow']) {
      // text layers: drop shadows become text-shadow (no spread / inset in CSS text-shadow)
      const ts = (n.effects || []).filter(e => e.visible !== false && e.type === 'DROP_SHADOW')
        .map(e => `${r2(e.offset?.x || 0)}px ${r2(e.offset?.y || 0)}px ${r2(e.radius || 0)}px ${(e.colorVar && this.tokens.aliasVar(e.colorVar)) || cssColor(e.color)}`);
      if (ts.length) fx['text-shadow'] = ts.join(', ');
      delete fx['box-shadow'];
    }
    Object.assign(css, fx);
    if (CONTAINERS.has(n.type) && n.type !== 'SECTION' && n.frameMaskDisabled !== true && n.type !== 'GROUP' && !n.resizeToFit) css.overflow = 'hidden';
    if (n.scrollDirection && n.scrollDirection !== 'NONE') css.overflow = n.scrollDirection === 'VERTICAL' ? 'hidden auto' : n.scrollDirection === 'HORIZONTAL' ? 'auto hidden' : 'auto';
    if (n.type === 'TEXT') Object.assign(css, this.textCss(n, cm));
    return css;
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
    if (cm.FONT_SIZE) css['font-size'] = cm.FONT_SIZE;
    if (cm.LINE_HEIGHT) css['line-height'] = cm.LINE_HEIGHT;
    if (cm.LETTER_SPACING) css['letter-spacing'] = cm.LETTER_SPACING;
    const align = n.textAlignHorizontal;
    if (align && align !== 'LEFT') css['text-align'] = align === 'JUSTIFIED' ? 'justify' : align.toLowerCase();
    if (n.textAutoResize === 'WIDTH_AND_HEIGHT') css['white-space'] = 'nowrap';
    else css['white-space'] = 'pre-wrap';
    if (n.textTruncation === 'ENDING') {
      if (n.maxLines > 1) Object.assign(css, { display: '-webkit-box', '-webkit-line-clamp': n.maxLines, '-webkit-box-orient': 'vertical', overflow: 'hidden' });
      else Object.assign(css, { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
    }
    if (n.textAlignVertical && n.textAlignVertical !== 'TOP' && n.textAutoResize !== 'WIDTH_AND_HEIGHT' && n.textAutoResize !== 'HEIGHT' && css.display === undefined) {
      Object.assign(css, { display: 'flex', 'flex-direction': 'column', 'justify-content': n.textAlignVertical === 'CENTER' ? 'center' : 'flex-end' });
    }
    if (n.paragraphSpacing) css['/* paragraph-spacing */'] = `${r2(n.paragraphSpacing)}px between paragraphs`;
    const fills = (n.fillPaints || []).filter(p => p.visible !== false);
    const st = this.doc.styleRef(n.styleIdForFill);
    if (fills.length === 1 && fills[0].type === 'SOLID') {
      const c = this.paint(fills[0], n.size?.x, n.size?.y);
      css.color = st && !c.startsWith('var(') ? `var(${this.tokens.styleVar(st)}, ${c})` : c;
    } else if (fills.length) {
      css.background = fills.map(p => this.paint(p, n.size?.x || 1, n.size?.y || 1)).filter(Boolean).reverse().join(', ');
      css['-webkit-background-clip'] = 'text'; css['background-clip'] = 'text'; css.color = 'transparent';
    }
    return css;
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
      const merged = { ...n, ...o, textAutoResize: 'HEIGHT', textAlignVertical: 'TOP', textTruncation: undefined };
      const css = this.textCss(merged);
      const diff = {};
      for (const [k, v] of Object.entries(css)) if (base[k] !== v && !k.startsWith('/*') && k !== 'white-space' && k !== 'display') diff[k] = v;
      if (o.hyperlink?.url) diff['/* link */'] = o.hyperlink.url;
      return { text: r.text, css: diff };
    });
  }

  interactionsOf(n) { return describeInteractions(this.doc, n); }

  // ---- classification
  isIcon(n) {
    if (!['FRAME', 'INSTANCE', 'SYMBOL', 'GROUP', 'BOOLEAN_OPERATION'].includes(n.type) || !n.size) return false;
    if (n.size.x > this.iconMaxSize || n.size.y > this.iconMaxSize) return false;
    let ok = true, any = false, count = 0;
    const walk = (m, depth) => {
      if (!ok || depth > 8) return;
      const kids = m.type === 'INSTANCE' ? this.doc.children(this.doc.node(gid(m.overriddenSymbolID || m.symbolData?.symbolID)) || {}) : this.doc.children(m);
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
  singleImage(n, kids) {
    if (kids.length) return null;
    const fills = (n.fillPaints || []).filter(p => p.visible !== false);
    return fills.length === 1 && fills[0].type === 'IMAGE' && fills[0].image?.hash ? fills[0] : null;
  }

  /** Context for descending into an instance's component children. */
  enterInstance(raw, n, sym, ctx) {
    const set = this.doc.componentSet(sym);
    const props = new Map(ctx.props);
    const defs = (set || sym).componentPropDefs || [];
    for (const d of defs) if (d.type !== 'VARIANT' && d.initialValue && !props.has(gid(d.id))) props.set(gid(d.id), d.initialValue);
    const assigned = {};
    for (const a of n.componentPropAssignments || []) {
      props.set(gid(a.defID), a.value);
      const def = defs.find(d => gid(d.id) === gid(a.defID));
      if (def) assigned[def.name.replace(/#.*$/, '')] = a.value?.textValue?.characters ?? a.value?.boolValue ?? (a.value?.guidValue ? this.doc.node(gid(a.value.guidValue))?.name : undefined);
    }
    const instKey = raw.overrideKey && raw.overrideKey.sessionID !== NULL_GUID ? gid(raw.overrideKey) : idOf(raw);
    const childCtx = { levels: [...ctx.levels.map(l => ({ map: l.map, prefix: [...l.prefix, instKey] })), { map: this.overrideMap(n), prefix: [] }], props, idPrefix: ctx.idPrefix ? `${ctx.idPrefix};${idOf(raw)}` : `I${idOf(raw)}` };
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
      const copy = { ...n, guid, visible: true, parentIndex: { guid: parentGuid || guid, position: String(idx).padStart(6, '0') }, _fid: c.idPrefix ? `${c.idPrefix};${idOf(r)}` : idOf(r) };
      let kids = this.doc.children(r), cc = c;
      if (n.type === 'INSTANCE') {
        const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
        if (sym) {
          cc = this.enterInstance(r, n, sym, c).childCtx;
          kids = this.doc.children(sym);
          copy.type = 'FRAME';
          for (const k of ['fillPaints', 'strokePaints', 'effects', 'cornerRadius', 'frameMaskDisabled', 'strokeWeight', 'strokeAlign']) if (copy[k] === undefined && sym[k] !== undefined) copy[k] = sym[k];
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
    const n0 = this.applyContext(raw, ctx);
    if (n0.visible === false) { this.stats.hidden++; return null; }
    const n = index ? { ...n0, _index: index } : n0;
    this.stats.nodes++;
    const spec = { id: ctx.idPrefix ? `${ctx.idPrefix};${idOf(raw)}` : idOf(raw), name: n.name, type: n.type };
    const symForBox = n.type === 'INSTANCE' ? this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID)) : null;
    spec.box = this.boxCss(n, parent, isRoot, this.doc.children(symForBox || raw));
    spec.style = this.styleCss(n);
    const st = this.doc.styleRef(n.styleIdForText);
    if (n.type === 'TEXT') {
      this.stats.text++;
      spec.text = n.textData?.characters ?? '';
      const runs = this.textRuns(n); if (runs) spec.runs = runs;
      if (st) spec.textStyle = { name: st.name, className: this.tokens.textClass(st) };
      if (n.hyperlink?.url) spec.href = n.hyperlink.url;
    }
    // instances inherit the main component's prototype interactions unless they override them
    const ix = this.interactionsOf(n.type === 'INSTANCE' && !n.prototypeInteractions?.length && symForBox ? symForBox : n);
    if (n.scrollBehavior === 'FIXED_WHEN_CHILD_OF_SCROLLING_FRAME') spec.scroll = 'fixed';
    else if (n.scrollBehavior === 'STICKY_SCROLLS') spec.scroll = 'sticky';
    if (ix) { spec.interactions = ix; this.interactions.push({ node: spec, from: n, list: ix }); }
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
        kids = this.doc.children(sym);
        childCtx = cc;
        layoutParent = { ...sym, ...n, stackMode: n.stackMode ?? sym.stackMode, stackSpacing: n.stackSpacing ?? sym.stackSpacing };
      } else spec.component = { name: '(missing component)', id: gid(n.symbolData?.symbolID) };
    }
    // leaf assets
    const hasMask = kids.some(k => k.mask);
    if (VECTORISH.has(n.type) || (!isRoot && this.isIcon(n))) {
      this.stats.vectors++;
      const label = spec.component?.name && !AUTO_NAME.test(spec.component.name) ? spec.component.name : (AUTO_NAME.test(n.name) ? n.type.toLowerCase() : n.name);
      const pureInstance = n.type === 'INSTANCE' && !n.symbolData?.symbolOverrides?.length && !ctx.levels.length;
      spec.asset = this.assets.svg(n, pureInstance ? `sym:${spec.component.id}:${r2(n.size.x)}x${r2(n.size.y)}` : `node:${spec.id}:${ctx.levels.length}`, label, { raw, ctx, conv: this });
      spec.assetKind = 'svg';
      return spec;
    }
    if (hasMask && !isRoot) {
      spec.asset = this.assets.raster(n, AUTO_NAME.test(n.name) ? 'masked-group' : n.name, { raw, ctx, conv: this });
      spec.assetKind = 'png';
      spec.note = 'mask group rendered to PNG';
      return spec;
    }
    const img = n.type !== 'TEXT' && !isRoot && this.singleImage(n, kids);
    if (img) { spec.image = { src: spec.style.background?.match(/url\(([^)]+)\)/)?.[1], fit: { FILL: 'cover', FIT: 'contain', TILE: 'none', STRETCH: 'fill' }[img.imageScaleMode] || 'cover', alt: img.altText || undefined }; delete spec.style.background; }
    const children = [];
    kids.forEach((k, i) => { const c = this.build(k, layoutParent, childCtx, false, i); if (c) children.push(c); });
    if (children.length) spec.children = children;
    return spec;
  }
}

// ---------------------------------------------------------------- interactive states (see interactions.mjs)
export function variantStates(doc, converter) { return variantStatesImpl(doc, converter, Converter); }
export { animationLoops, flattenStyles };
