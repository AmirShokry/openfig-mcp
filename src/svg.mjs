// Figma node -> standalone SVG, drawn from the geometry Figma stored in the file:
//   - shapes, vectors, booleans: precomputed fillGeometry / strokeGeometry outlines
//   - text: per-glyph outlines (derivedTextData.glyphs), so no font has to be installed
//   - instances: the override- and property-resolved tree, using Figma's derived sizes/geometry
//   - clipping ("clip content"), masks, gradients, image fills, shadows and blurs
import { gid, hex } from './util.mjs';
import { geometryPath, glyphPath } from './geometry.mjs';

// Figma blur radius -> Gaussian standard deviation (measured against Figma exports), and filter margin in σ
const BLUR_SCALE = 0.5, PAD_MULT = 3, SHADOW_SCALE = 0.5, RAD = 1; // radial gradients: Figma's handle sits on the edge (measured against Figma exports)
const ID = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
const n3 = v => { const r = Math.round((+v || 0) * 1000) / 1000; return Object.is(r, -0) ? 0 : r; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const matrix = t => `matrix(${n3(t.m00)} ${n3(t.m10)} ${n3(t.m01)} ${n3(t.m11)} ${n3(t.m02)} ${n3(t.m12)})`;
const isIdentity = t => !t || (Math.abs(t.m00 - 1) < 1e-6 && Math.abs(t.m11 - 1) < 1e-6 && Math.abs(t.m01) < 1e-6 && Math.abs(t.m10) < 1e-6 && Math.abs(t.m02) < 1e-6 && Math.abs(t.m12) < 1e-6);
const visiblePaints = ps => (ps || []).filter(p => p && p.visible !== false && (p.opacity ?? 1) > 0);
const c255 = v => Math.round(Math.max(0, Math.min(1, v ?? 0)) * 255);
const rgb = c => `#${[c.r, c.g, c.b].map(v => c255(v).toString(16).padStart(2, '0')).join('')}`;

function invert(t) {
  const det = t.m00 * t.m11 - t.m01 * t.m10 || 1e-9;
  const a = t.m11 / det, b = -t.m01 / det, c = -t.m10 / det, d = t.m00 / det;
  return { m00: a, m01: b, m02: -(a * t.m02 + b * t.m12), m10: c, m11: d, m12: -(c * t.m02 + d * t.m12) };
}
const mul = (A, B) => ({
  m00: A.m00 * B.m00 + A.m01 * B.m10, m01: A.m00 * B.m01 + A.m01 * B.m11, m02: A.m00 * B.m02 + A.m01 * B.m12 + A.m02,
  m10: A.m10 * B.m00 + A.m11 * B.m10, m11: A.m10 * B.m01 + A.m11 * B.m11, m12: A.m10 * B.m02 + A.m11 * B.m12 + A.m12,
});
const apply = (t, x, y) => [t.m00 * x + t.m01 * y + t.m02, t.m10 * x + t.m11 * y + t.m12];

/** Width/height of PNG, JPEG, GIF or WEBP bytes. */
export function imageSize(b) {
  try {
    if (b[0] === 0x89 && b[1] === 0x50) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (b[0] === 0x47 && b[1] === 0x49) return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
    if (b[0] === 0x52 && b[8] === 0x57) {
      const f = b.toString('ascii', 12, 16);
      if (f === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
      if (f === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
      if (f === 'VP8L') { const v = b.readUInt32LE(21); return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) }; }
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let o = 2;
      while (o < b.length) {
        if (b[o] !== 0xff) { o++; continue; }
        const m = b[o + 1], len = b.readUInt16BE(o + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(o + 7), h: b.readUInt16BE(o + 5) };
        o += 2 + len;
      }
    }
  } catch { /* fall through */ }
  return null;
}
const MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const sniff = b => b[0] === 0x89 ? 'png' : b[0] === 0xff ? 'jpg' : b[0] === 0x47 ? 'gif' : b[0] === 0x52 ? 'webp' : 'png';

/** SVG font attributes for a Figma font name. */
function fontAttrs(fontName) {
  const style = fontName?.style || '';
  const weight = /thin|hairline/i.test(style) ? 100 : /extra ?light|ultra ?light/i.test(style) ? 200 : /light/i.test(style) ? 300
    : /semi ?bold|demi/i.test(style) ? 600 : /extra ?bold|ultra ?bold/i.test(style) ? 800 : /black|heavy/i.test(style) ? 900
    : /bold/i.test(style) ? 700 : /medium/i.test(style) ? 500 : 400;
  return { family: fontName?.family || 'sans-serif', weight, italic: /italic|oblique/i.test(style) };
}

const RENDERABLE = new Set(['FRAME', 'GROUP', 'SECTION', 'SYMBOL', 'INSTANCE', 'RECTANGLE', 'ROUNDED_RECTANGLE', 'ELLIPSE', 'VECTOR', 'STAR', 'LINE', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION', 'TEXT', 'SHAPE_WITH_TEXT', 'STICKY', 'CONNECTOR', 'TABLE', 'WASHI_TAPE', 'HIGHLIGHT']);
const CLIPPABLE = new Set(['FRAME', 'SYMBOL', 'INSTANCE']);

/**
 * Renders nodes to SVG. One instance can render many nodes; glyph/image definitions are per call.
 * `conv` is a Converter (it resolves instance overrides and component properties).
 */
export class SvgRenderer {
  constructor(doc, conv) {
    this.doc = doc;
    this.conv = conv;
    this.message = doc.deck.message;
  }

  /**
   * @param raw   the node to render (as stored in the file)
   * @param ctx   its override context when it lives inside an instance
   * @returns {{ svg: string, width: number, height: number, stats: object }}
   */
  render(raw, ctx = { levels: [], props: new Map() }, { background, bake } = {}) {
    this.defs = [];
    this.seq = 0;
    this.prefix = `f${(SvgRenderer.calls = (SvgRenderer.calls || 0) + 1).toString(36)}_`;
    this.glyphDefs = new Map();
    this.imageDefs = new Map();
    this.modeStack = [ctx.modes || new Map()];
    this.stats = { nodes: 0, culled: 0, glyphs: 0, textFallback: 0, images: 0, missingImages: 0, masks: 0, clips: 0 };
    const n = this.conv.applyContext(raw, ctx);
    const w = Math.max(1, n3(n.size?.x || 1)), h = Math.max(1, n3(n.size?.y || 1));
    // layers entirely outside the visible (clipped) area are skipped: Figma doesn't draw them either,
    // and resvg can crash on clipped content that is fully outside its clip
    const body = this.node(raw, ctx, { root: true, M: ID, clip: { x0: 0, y0: 0, x1: w, y1: h } });
    const bg = background ? `<rect width="${w}" height="${h}" fill="${esc(background)}"/>` : '';
    const defs = this.defs.length ? `<defs>${this.defs.join('')}</defs>` : '';
    if (bake) {
      // drawn rotated inside its bounding box (see rotatedBox in convert.mjs)
      const bw = Math.max(1, n3(bake.w + 2 * bake.pad.w)), bh = Math.max(1, n3(bake.h + 2 * bake.pad.h));
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${bw}" height="${bh}" viewBox="0 0 ${bw} ${bh}" fill="none">${defs}<g transform="${matrix(bake.matrix)}">${body}</g></svg>`;
      return { svg, width: bw, height: bh, stats: this.stats };
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none">${defs}${bg}${body}</svg>`;
    return { svg, width: w, height: h, stats: this.stats };
  }

  id(kind) { return `${this.prefix}${kind}${(this.seq++).toString(36)}`; }

  /** Effective node + the children (raw) and context to render them with. */
  resolve(raw, ctx) {
    let n = this.conv.applyContext(raw, ctx);
    let kids = this.doc.children(raw), childCtx = ctx;
    if (n.type === 'INSTANCE') {
      const sym = this.doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
      if (sym) {
        childCtx = this.conv.enterInstance(raw, n, sym, ctx).childCtx;
        kids = this.doc.children(sym);
        n = this.conv.instanceNode(raw, n, sym);
        // the component's outline is only valid when the instance has the same size
        const same = sym.size && n.size && Math.abs(sym.size.x - n.size.x) < 0.01 && Math.abs(sym.size.y - n.size.y) < 0.01;
        for (const k of ['fillGeometry', 'strokeGeometry']) if (same && n[k] === undefined && sym[k] !== undefined) n = { ...n, [k]: sym[k] };
        if (!same && gid(raw.symbolData?.symbolID) !== gid(sym.guid) && n.fillGeometry === raw.fillGeometry) n = { ...n, fillGeometry: undefined, strokeGeometry: n.strokeGeometry === raw.strokeGeometry ? undefined : n.strokeGeometry };
      }
    }
    // with a fill / stroke style, the style's paints are the source of truth: the layer's copy can be stale
    // (e.g. avatars whose photo is a per-instance style: the copy still holds the component's photo)
    const fs = this.doc.styleRef?.(n.styleIdForFill), ss = this.doc.styleRef?.(n.styleIdForStrokeFill);
    if (fs?.fillPaints?.length && fs.fillPaints !== n.fillPaints) n = { ...n, fillPaints: fs.fillPaints };
    if (ss?.fillPaints?.length && ss.fillPaints !== n.strokePaints) n = { ...n, strokePaints: ss.fillPaints };
    return { n, kids, childCtx };
  }

  node(raw, ctx, { root = false, M = ID, clip = null } = {}) {
    if (raw.phase === 'REMOVED') return '';
    const { n, kids, childCtx } = this.resolve(raw, ctx);
    if (!root && (n.visible === false || (n.opacity ?? 1) <= 0)) return '';
    if (!RENDERABLE.has(n.type) && !root) return '';
    const w = n.size?.x || 0, h = n.size?.y || 0;
    const Mn = root ? M : mul(M, n.transform || ID); // node space -> root space
    const box = bounds(Mn, w, h, outset(n));
    // a layer outside the visible area isn't drawn; one that doesn't clip can still have children inside it
    const outside = clip && !(box.x0 < clip.x1 && box.x1 > clip.x0 && box.y0 < clip.y1 && box.y1 > clip.y0);
    if (outside && (!kids.length || n.type === 'TEXT' || (CLIPPABLE.has(n.type) && n.frameMaskDisabled !== true))) { this.stats.culled++; return ''; }
    this.stats.nodes++;
    this.modeStack.push(this.doc.modesFrom(n, this.modeStack[this.modeStack.length - 1]));
    try { return this.draw(n, kids, childCtx, { root, Mn, outside, w, h, clip }); } finally { this.modeStack.pop(); }
  }

  draw(n, kids, childCtx, { root, Mn, outside, w, h, clip }) {
    // frames clip unless "clip content" is off; scrolling containers always clip
    const clips = CLIPPABLE.has(n.type) && (n.frameMaskDisabled !== true || (n.scrollDirection && n.scrollDirection !== 'NONE'));
    const childClip = clips ? intersect(clip, bounds(Mn, w, h, 0)) : clip;
    let inner = '';

    if (n.type === 'TEXT') inner = this.text(n);
    else if (n.type === 'BOOLEAN_OPERATION') inner = this.fills(n) + this.strokes(n);
    else {
      const fills = outside ? '' : this.fills(n);
      const children = kids.length && (!childClip || (childClip.x1 > childClip.x0 && childClip.y1 > childClip.y0)) ? this.children(kids, childCtx, Mn, childClip) : '';
      if (children && clips) {
        // The frame's fills go inside the clipped group with its children: a clipped group is
        // composited on its own, so children with blend modes (overlay, soft light…) need the
        // frame's background inside it to blend with. The fills are the frame's shape, so the
        // clip doesn't change them.
        const cid = this.id('c');
        this.defs.push(`<clipPath id="${cid}">${this.shapeElements(n).map(d => `<path d="${d}"/>`).join('')}</clipPath>`);
        this.stats.clips++;
        inner = `<g clip-path="url(#${cid})">${fills}${children}</g>`;
      } else inner = fills + children;
      if (!outside) inner += this.strokes(n); // Figma draws strokes above the layer's content
    }
    if (!inner) return '';

    const attrs = [];
    if (!root && !isIdentity(n.transform)) attrs.push(`transform="${matrix(n.transform)}"`);
    if ((n.opacity ?? 1) < 1) attrs.push(`opacity="${n3(n.opacity)}"`);
    const blend = BLEND[n.blendMode];
    if (blend) attrs.push(`style="mix-blend-mode:${blend}"`);
    const filter = outside ? null : this.effects(n, w, h);
    if (filter) inner = `<g filter="url(#${filter})">${inner}</g>`;
    const label = n.name ? ` data-name="${esc(String(n.name).slice(0, 80))}"` : '';
    return `<g${label}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</g>`;
  }

  /** Children in order, applying masks (a mask layer masks the siblings above it). */
  children(kids, ctx, M = ID, clip = null) {
    const out = [];
    let maskId = null, masked = [];
    const flush = () => { if (maskId && masked.length) out.push(`<g mask="url(#${maskId})">${masked.join('')}</g>`); masked = []; };
    for (const k of kids) {
      const eff = this.conv.applyContext(k, ctx);
      if (eff.mask && eff.visible !== false) {
        flush();
        const content = this.node(k, ctx, { M, clip: null });
        maskId = this.id('m');
        const type = eff.maskType === 'LUMINANCE' ? 'luminance' : 'alpha';
        this.defs.push(`<mask id="${maskId}" mask-type="${type}" style="mask-type:${type}" maskUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000">${type === 'alpha' ? content.replace(/fill-opacity="[\d.]+"/g, '') : content}</mask>`);
        this.stats.masks++;
        continue;
      }
      const s = this.node(k, ctx, { M, clip });
      if (!s) continue;
      if (maskId) masked.push(s); else out.push(s);
    }
    flush();
    return out.join('');
  }

  // ---------------------------------------------------------------- geometry
  /** Path data of the node's outline (fill geometry, or a rounded rectangle / ellipse). */
  shapeElements(n) {
    const geo = (n.fillGeometry || []).map(g => geometryPath(this.message, g)?.d).filter(Boolean);
    if (geo.length) return geo;
    const w = n.size?.x || 0, h = n.size?.y || 0;
    if (n.type === 'ELLIPSE') return [`M${n3(w / 2)} 0A${n3(w / 2)} ${n3(h / 2)} 0 1 1 ${n3(w / 2)} ${n3(h)}A${n3(w / 2)} ${n3(h / 2)} 0 1 1 ${n3(w / 2)} 0Z`];
    return [roundedRect(w, h, radii(n))];
  }

  fills(n) {
    const paints = visiblePaints(n.fillPaints);
    if (!paints.length) return '';
    const w = n.size?.x || 0, h = n.size?.y || 0;
    let geos = (n.fillGeometry || []).map(g => ({ d: geometryPath(this.message, g)?.d, rule: g.windingRule, styleID: g.styleID })).filter(g => g.d);
    if (!geos.length) {
      if (['VECTOR', 'LINE', 'STAR', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION'].includes(n.type)) return '';
      geos = this.shapeElements(n).map(d => ({ d }));
    }
    const overrides = new Map((n.vectorData?.styleOverrideTable || []).map(s => [s.styleID, s]));
    let out = '';
    for (const g of geos) {
      const own = g.styleID && overrides.get(g.styleID)?.fillPaints;
      const list = own ? visiblePaints(own) : paints;
      for (const p of list) out += this.paintPath(g.d, p, w, h, g.rule === 'EVENODD' ? ' fill-rule="evenodd"' : '');
    }
    return out;
  }

  /** One path filled with one paint. */
  paintPath(d, p, w, h, extra = '') {
    if (p.type === 'IMAGE') return this.imagePaint(d, p, w, h, extra);
    const f = this.paint(p, w, h);
    if (!f) return '';
    if (f.wedges) {
      const cid = this.id('c');
      this.defs.push(`<clipPath id="${cid}"><path d="${d}"${extra.replace('fill-rule', 'clip-rule')}/></clipPath>`);
      return `<g clip-path="url(#${cid})"${f.opacity < 1 ? ` opacity="${n3(f.opacity)}"` : ''}>${f.wedges}</g>`;
    }
    return `<path d="${d}" fill="${f.fill}"${f.opacity < 1 ? ` fill-opacity="${n3(f.opacity)}"` : ''}${extra}/>`;
  }

  /** SOLID / gradient paint -> { fill, opacity } (gradients registered in defs, in the node's box). */
  /** A paint's color, resolved through its bound variable in the active modes (the stored color can be stale). */
  color(c, colorVar) {
    const alias = colorVar?.value?.alias;
    if (alias) {
      const v = this.doc.resolveVariable(alias, this.modeStack[this.modeStack.length - 1]);
      if (v?.colorValue) return v.colorValue;
    }
    return c || {};
  }

  paint(p, w, h) {
    const po = p.opacity ?? 1;
    if (p.type === 'SOLID') { const c = this.doc.paintColor(p, this.modeStack[this.modeStack.length - 1]); return { fill: rgb(c), opacity: c.a }; }
    if (!p.type?.startsWith('GRADIENT')) return null;
    const stopsSrc = p.stopsVar?.length === p.stops?.length ? p.stops.map((s, i) => ({ ...s, color: this.color(s.color, p.stopsVar[i]?.colorVar) })) : (p.stops || []);
    const stops = stopsSrc.map(s => `<stop offset="${n3(s.position)}" stop-color="${rgb(s.color)}"${(s.color?.a ?? 1) < 1 ? ` stop-opacity="${n3(s.color.a)}"` : ''}/>`).join('');
    const inv = invert(p.transform || ID);
    const px = (x, y) => { const [u, v] = apply(inv, x, y); return [u * w, v * h]; };
    const gid_ = this.id('g');
    if (p.type === 'GRADIENT_LINEAR') {
      const [x1, y1] = px(0, 0.5), [x2, y2] = px(1, 0.5);
      this.defs.push(`<linearGradient id="${gid_}" gradientUnits="userSpaceOnUse" x1="${n3(x1)}" y1="${n3(y1)}" x2="${n3(x2)}" y2="${n3(y2)}">${stops}</linearGradient>`);
      return { fill: `url(#${gid_})`, opacity: po };
    }
    const [cx, cy] = px(0.5, 0.5), [ax, ay] = px(1, 0.5), [bx, by] = px(0.5, 1);
    if (p.type === 'GRADIENT_ANGULAR') return { wedges: this.conic(p, cx, cy, Math.atan2(ay - cy, ax - cx), Math.max(w, h) * 2), opacity: po };
    // radial (and diamond, approximated as radial): unit circle -> ellipse through the handle points
    this.defs.push(`<radialGradient id="${gid_}" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="matrix(${n3((ax - cx) * RAD)} ${n3((ay - cy) * RAD)} ${n3((bx - cx) * RAD)} ${n3((by - cy) * RAD)} ${n3(cx)} ${n3(cy)})">${stops}</radialGradient>`);
    return { fill: `url(#${gid_})`, opacity: po };
  }

  /** Angular (conic) gradient as thin solid wedges: SVG has no conic gradients. */
  conic(p, cx, cy, start, R) {
    const stops = [...(p.stops || [])].sort((a, b) => a.position - b.position);
    if (!stops.length) return '';
    const at = t => {
      if (t <= stops[0].position) return stops[0].color;
      for (let i = 1; i < stops.length; i++) if (t <= stops[i].position) {
        const a = stops[i - 1], b = stops[i], k = (t - a.position) / ((b.position - a.position) || 1);
        return { r: a.color.r + (b.color.r - a.color.r) * k, g: a.color.g + (b.color.g - a.color.g) * k, b: a.color.b + (b.color.b - a.color.b) * k, a: (a.color.a ?? 1) + ((b.color.a ?? 1) - (a.color.a ?? 1)) * k };
      }
      return stops[stops.length - 1].color;
    };
    const N = 120;
    let out = '';
    for (let i = 0; i < N; i++) {
      const a0 = start + (i / N) * 2 * Math.PI, a1 = start + ((i + 1.15) / N) * 2 * Math.PI;
      const c = at((i + 0.5) / N);
      out += `<path d="M${n3(cx)} ${n3(cy)}L${n3(cx + R * Math.cos(a0))} ${n3(cy + R * Math.sin(a0))}L${n3(cx + R * Math.cos(a1))} ${n3(cy + R * Math.sin(a1))}Z" fill="${rgb(c)}"${(c.a ?? 1) < 1 ? ` fill-opacity="${n3(c.a)}"` : ''}/>`;
    }
    return out;
  }

  imagePaint(d, p, w, h, extra) {
    const hash = p.image?.hash ? hex(p.image.hash) : null;
    const bytes = hash ? this.doc.readImage(hash) : null;
    if (!bytes) {
      this.stats.missingImages++;
      return `<path d="${d}" fill="#d9d9d9"${extra}/>`;
    }
    this.stats.images++;
    let ref = this.imageDefs.get(hash);
    const size = imageSize(bytes) || { w: p.originalImageWidth || w || 1, h: p.originalImageHeight || h || 1 };
    if (!ref) {
      ref = this.id('i');
      this.imageDefs.set(hash, ref);
      this.defs.push(`<image id="${ref}" width="${size.w}" height="${size.h}" preserveAspectRatio="none" xlink:href="data:${MIME[sniff(bytes)]};base64,${bytes.toString('base64')}"/>`);
    }
    const iw = size.w, ih = size.h;
    let place;
    const mode = p.imageScaleMode || 'FILL';
    if (mode === 'TILE') {
      const s = p.scalingFactor || 1;
      const pid = this.id('p');
      this.defs.push(`<pattern id="${pid}" patternUnits="userSpaceOnUse" width="${n3(iw * s)}" height="${n3(ih * s)}"><use xlink:href="#${ref}" transform="scale(${n3(s)})"/></pattern>`);
      return `<path d="${d}" fill="url(#${pid})"${(p.opacity ?? 1) < 1 ? ` fill-opacity="${n3(p.opacity)}"` : ''}${extra}/>`;
    }
    if (mode === 'STRETCH' && p.transform && !isIdentity(p.transform)) {
      // crop: paint.transform maps the node's unit square into the image's unit square
      const M = mul(mul({ m00: w, m01: 0, m02: 0, m10: 0, m11: h, m12: 0 }, invert(p.transform)), { m00: 1 / iw, m01: 0, m02: 0, m10: 0, m11: 1 / ih, m12: 0 });
      place = matrix(M);
    } else if (mode === 'STRETCH') {
      place = `matrix(${n3(w / iw)} 0 0 ${n3(h / ih)} 0 0)`;
    } else {
      const s = mode === 'FIT' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
      let M = { m00: s, m01: 0, m02: (w - iw * s) / 2, m10: 0, m11: s, m12: (h - ih * s) / 2 };
      const rot = ((p.rotation || 0) % 360 + 360) % 360;
      if (rot) { // rotate the image around the node's center
        const r = rot * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
        const R = { m00: c, m01: -sn, m02: w / 2 - c * w / 2 + sn * h / 2, m10: sn, m11: c, m12: h / 2 - sn * w / 2 - c * h / 2 };
        M = mul(R, M);
      }
      place = matrix(M);
    }
    const cid = this.id('c');
    this.defs.push(`<clipPath id="${cid}"><path d="${d}"${extra.replace('fill-rule', 'clip-rule')}/></clipPath>`);
    return `<g clip-path="url(#${cid})"${(p.opacity ?? 1) < 1 ? ` opacity="${n3(p.opacity)}"` : ''}><use xlink:href="#${ref}" transform="${place}"/></g>`;
  }

  /**
   * Strokes. Figma stores stroke outlines (strokeGeometry). For INSIDE / OUTSIDE strokes on closed
   * shapes the outline is twice as wide and centered, and Figma clips it to (or masks it out of) the
   * shape; do the same.
   */
  strokes(n) {
    const paints = visiblePaints(n.strokePaints);
    // weights as Figma draws them (bound variables over the stored copies; see Converter.strokeSides)
    const ss = this.conv?.strokeSides ? this.conv.strokeSides(n) : { sides: ['Top', 'Right', 'Bottom', 'Left'].map(k => n[`border${k}Weight`] || 0), all: n.strokeWeight ?? 0 };
    const sw = n.borderStrokeWeightsIndependent ? Math.max(...ss.sides) : ss.all;
    const hasIndependent = n.borderStrokeWeightsIndependent && ss.sides.some(v => v > 0);
    if (!paints.length || (!(sw > 0) && !hasIndependent)) return '';
    const w = n.size?.x || 0, h = n.size?.y || 0;
    const align = n.strokeAlign || 'CENTER';
    const closed = n.type !== 'LINE' && (n.fillGeometry?.length || !['VECTOR', 'STAR', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION'].includes(n.type));
    let body = '';
    const geos = (n.strokeGeometry || []).map(g => ({ d: geometryPath(this.message, g)?.d, rule: g.windingRule })).filter(g => g.d);
    if (geos.length && !hasIndependent) {
      const d = geos.map(g => g.d).join('');
      const rule = geos.length > 1 || geos.some(g => g.rule === 'EVENODD') ? ' fill-rule="evenodd"' : '';
      for (const p of paints) body += this.paintPath(d, p, w, h, rule);
    } else if (hasIndependent) {
      // per-side borders (inside aligned)
      const [t, r, b, l] = ss.sides;
      const d = [t && `M0 0H${n3(w)}V${n3(t)}H0Z`, b && `M0 ${n3(h - b)}H${n3(w)}V${n3(h)}H0Z`, l && `M0 0H${n3(l)}V${n3(h)}H0Z`, r && `M${n3(w - r)} 0H${n3(w)}V${n3(h)}H${n3(w - r)}Z`].filter(Boolean).join('');
      for (const p of paints) body += this.paintPath(d, p, w, h);
      const cid = this.id('c');
      this.defs.push(`<clipPath id="${cid}">${this.shapeElements(n).map(s => `<path d="${s}"/>`).join('')}</clipPath>`);
      return `<g clip-path="url(#${cid})">${body}</g>`;
    } else {
      // no outline stored: stroke the shape (2x width for inside/outside, then clip / mask)
      const width = align === 'CENTER' || !closed ? sw : sw * 2;
      const dash = n.dashPattern?.length ? ` stroke-dasharray="${n.dashPattern.map(n3).join(' ')}"` : '';
      const cap = { ROUND: 'round', SQUARE: 'square' }[n.strokeCap] || 'butt', join = { ROUND: 'round', BEVEL: 'bevel' }[n.strokeJoin] || 'miter';
      for (const p of paints) {
        const f = this.paint(p, w, h);
        if (!f || f.wedges) continue;
        for (const d of this.shapeElements(n)) body += `<path d="${d}" stroke="${f.fill}" stroke-width="${n3(width)}"${f.opacity < 1 ? ` stroke-opacity="${n3(f.opacity)}"` : ''} stroke-linecap="${cap}" stroke-linejoin="${join}"${dash}/>`;
      }
    }
    if (!body) return '';
    if (!closed || align === 'CENTER') return body;
    if (align === 'INSIDE') {
      const cid = this.id('c');
      this.defs.push(`<clipPath id="${cid}">${this.shapeElements(n).map(s => `<path d="${s}"/>`).join('')}</clipPath>`);
      return `<g clip-path="url(#${cid})">${body}</g>`;
    }
    // OUTSIDE: everything except the shape
    const mid = this.id('m');
    this.defs.push(`<mask id="${mid}" maskUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000"><rect x="-100000" y="-100000" width="200000" height="200000" fill="#fff"/>${this.shapeElements(n).map(s => `<path d="${s}" fill="#000"/>`).join('')}</mask>`);
    return `<g mask="url(#${mid})">${body}</g>`;
  }

  // ---------------------------------------------------------------- text
  text(n) {
    const dt = n.derivedTextData;
    const chars = n.textData?.characters ?? '';
    const glyphs = dt?.glyphs || [];
    if (!glyphs.length || this.staleGlyphs(n)) return this.textFallback(n);
    const w = n.size?.x || 0, h = n.size?.y || 0;
    const styleIds = n.textData?.characterStyleIDs || [];
    const table = new Map((n.textData?.styleOverrideTable || []).map(s => [s.styleID, s]));
    const paintsFor = sid => { const o = sid ? table.get(sid) : null; return visiblePaints(o?.fillPaints || n.fillPaints); };
    const trunc = dt.truncationStartIndex >= 0 ? dt.truncationStartIndex : -1;
    // group glyphs by style so each run gets its own paint
    const runs = new Map();
    for (const g of glyphs) {
      if (g.commandsBlob === undefined || g.commandsBlob === null) continue;
      if (trunc >= 0 && g.firstCharacter >= trunc) continue; // truncated: the ellipsis is drawn below
      const sid = styleIds[g.firstCharacter] || 0;
      if (!runs.has(sid)) runs.set(sid, []);
      runs.get(sid).push(g);
    }
    let out = '';
    for (const [sid, list] of runs) {
      const paints = paintsFor(sid);
      if (!paints.length) continue;
      const solid = paints.length === 1 && paints[0].type === 'SOLID';
      if (solid) {
        const f = this.paint(paints[0], w, h);
        const uses = list.map(g => this.glyphUse(g)).join('');
        if (uses) out += `<g fill="${f.fill}"${f.opacity < 1 ? ` fill-opacity="${n3(f.opacity)}"` : ''}>${uses}</g>`;
      } else {
        const d = list.map(g => glyphPath(this.message, g)?.d || '').join('');
        if (d) for (const p of paints) out += this.paintPath(d, p, w, h);
      }
      this.stats.glyphs += list.length;
    }
    if (trunc >= 0) out += this.ellipsis(n, glyphs.filter(g => g.firstCharacter < trunc), styleIds, table, paintsFor);
    for (const dec of dt.decorations || []) {
      const paints = paintsFor(dec.styleID);
      const d = (dec.rects || []).map(r => `M${n3(r.x)} ${n3(r.y)}h${n3(r.w)}v${n3(r.h)}h${n3(-r.w)}Z`).join('');
      if (d) for (const p of paints) out += this.paintPath(d, p, w, h);
    }
    // text stroke: Figma's stored outline. Outside strokes go under the glyphs (their inner half is
    // covered, as in Figma); inside strokes are clipped to the glyphs; center strokes go on top.
    const sp = visiblePaints(n.strokePaints);
    const geos = (n.strokeGeometry || []).map(g => geometryPath(this.message, g)?.d).filter(Boolean);
    if (sp.length && n.strokeWeight > 0 && geos.length) {
      const d = geos.join('');
      let stroke = sp.map(p => this.paintPath(d, p, w, h, geos.length > 1 ? ' fill-rule="evenodd"' : '')).join('');
      const align = n.strokeAlign || 'CENTER';
      if (align === 'OUTSIDE') return stroke + out;
      if (align === 'INSIDE') {
        const cid = this.id('c');
        const glyphD = glyphs.map(g => glyphPath(this.message, g)?.d || '').join('');
        this.defs.push(`<clipPath id="${cid}"><path d="${glyphD}"/></clipPath>`);
        stroke = `<g clip-path="url(#${cid})">${stroke}</g>`;
      }
      return out + stroke;
    }
    return out;
  }

  /**
   * The "…" of truncated text, right after the last glyph that is kept. Figma's stored glyphs past the
   * truncation point don't reliably hold the ellipsis (a fallback font maps it to a single full stop),
   * so it is set as text in the run's font, on the last glyph's baseline.
   */
  ellipsis(n, kept, styleIds, table, paintsFor) {
    const last = kept.reduce((a, g) => (!a || (g.position?.x ?? 0) >= (a.position?.x ?? 0) && (g.position?.y ?? 0) >= (a.position?.y ?? 0) - 0.5 ? g : a), null);
    const sid = last ? styleIds[last.firstCharacter] || 0 : 0;
    const o = sid ? table.get(sid) : null;
    const fs = last?.fontSize || o?.fontSize || n.fontSize || 16;
    const paints = paintsFor(sid);
    const f = paints[0] ? this.paint(paints[0], n.size?.x || 0, n.size?.y || 0) : { fill: '#000', opacity: 1 };
    const x = last ? (last.position?.x ?? 0) + (last.advance || 0) * fs : 0;
    const y = last ? (last.position?.y ?? 0) : fs;
    const { family, weight, italic } = fontAttrs(o?.fontName || n.fontName);
    return `<text x="${n3(x)}" y="${n3(y)}" font-family="${esc(family)}, sans-serif" font-size="${n3(fs)}" font-weight="${weight}"${italic ? ' font-style="italic"' : ''} fill="${f?.fill || '#000'}"${f?.opacity < 1 ? ` fill-opacity="${n3(f.opacity)}"` : ''}>…</text>`;
  }

  /** A glyph as a <use> of a shared outline (outlines repeat a lot: same character, same size). */
  glyphUse(g) {
    const key = `${g.commandsBlob}@${g.fontSize}`;
    let ref = this.glyphDefs.get(key);
    if (ref === undefined) {
      const p = glyphPath(this.message, { ...g, position: { x: 0, y: 0 }, rotation: 0 });
      ref = p ? this.id('t') : null;
      if (ref) this.defs.push(`<path id="${ref}" d="${p.d}"/>`);
      this.glyphDefs.set(key, ref);
    }
    if (!ref) return ''; // whitespace
    const { x = 0, y = 0 } = g.position || {};
    if (g.rotation) return `<use xlink:href="#${ref}" transform="translate(${n3(x)} ${n3(y)}) rotate(${n3(g.rotation * 180 / Math.PI)})"/>`;
    return `<use xlink:href="#${ref}" x="${n3(x)}" y="${n3(y)}"/>`;
  }

  /** Glyph layout no longer matches the characters (text changed without Figma re-laying it out). */
  staleGlyphs(n) {
    const chars = n.textData?.characters ?? '';
    const glyphs = n.derivedTextData?.glyphs || [];
    if (!glyphs.length) return !!chars.trim();
    const map = n.derivedTextData.logicalIndexToCharacterOffsetMap;
    if (Array.isArray(map) && map.length && Math.abs(map.length - chars.length) > 1) return true;
    let max = 0;
    for (const g of glyphs) if (g.firstCharacter > max) max = g.firstCharacter;
    return max >= chars.length + 1 || chars.length > max + 4;
  }

  /** Text without usable glyph outlines: SVG text in the design's font (needs the font to look right). */
  textFallback(n) {
    const chars = n.textData?.characters ?? '';
    if (!chars.trim()) return '';
    this.stats.textFallback++;
    (this.stats.fallbackText ||= []).length < 10 && this.stats.fallbackText.push(chars.slice(0, 40));
    const paints = visiblePaints(n.fillPaints);
    const f = paints[0] ? this.paint(paints[0], n.size?.x || 0, n.size?.y || 0) : { fill: '#000', opacity: 1 };
    const fs = n.fontSize || 16;
    const lh = n.lineHeight?.units === 'PIXELS' ? n.lineHeight.value : n.lineHeight?.units === 'PERCENT' ? fs * n.lineHeight.value / 100 : fs * 1.2;
    const w = n.size?.x || 0;
    const anchor = { CENTER: 'middle', RIGHT: 'end' }[n.textAlignHorizontal] || 'start';
    const x = anchor === 'middle' ? w / 2 : anchor === 'end' ? w : 0;
    const { family, weight } = fontAttrs(n.fontName);
    const lines = chars.split('\n');
    const tspans = lines.map((l, i) => `<tspan x="${n3(x)}" y="${n3(lh * i + (lh + fs * 0.7) / 2)}">${esc(l)}</tspan>`).join('');
    return `<text font-family="${esc(family)}, sans-serif" font-size="${n3(fs)}" font-weight="${weight}" text-anchor="${anchor}" fill="${f?.fill || '#000'}"${f?.opacity < 1 ? ` fill-opacity="${n3(f.opacity)}"` : ''}>${tspans}</text>`;
  }

  // ---------------------------------------------------------------- effects
  effects(n, w, h) {
    const fx = (n.effects || []).filter(e => e.visible !== false);
    if (!fx.length) return null;
    const drops = fx.filter(e => e.type === 'DROP_SHADOW'), inners = fx.filter(e => e.type === 'INNER_SHADOW');
    const blur = fx.find(e => e.type === 'LAYER_BLUR' || e.type === 'FOREGROUND_BLUR'); // Figma stores layer blur as FOREGROUND_BLUR
    if (!drops.length && !inners.length && !blur) return null;
    const id = this.id('e');
    let pad = 0;
    for (const e of fx) pad = Math.max(pad, (e.radius || 0) * BLUR_SCALE * PAD_MULT + Math.abs(e.spread || 0) + Math.max(Math.abs(e.offset?.x || 0), Math.abs(e.offset?.y || 0)));
    pad += 4;
    const prim = [], merge = [];
    drops.forEach((e, i) => {
      let src = 'SourceAlpha';
      if (e.spread) { prim.push(`<feMorphology in="SourceAlpha" operator="${e.spread > 0 ? 'dilate' : 'erode'}" radius="${n3(Math.abs(e.spread))}" result="${id}s${i}"/>`); src = `${id}s${i}`; }
      prim.push(`<feGaussianBlur in="${src}" stdDeviation="${n3((e.radius || 0) * SHADOW_SCALE)}" result="${id}b${i}"/>`);
      prim.push(`<feOffset in="${id}b${i}" dx="${n3(e.offset?.x || 0)}" dy="${n3(e.offset?.y || 0)}" result="${id}o${i}"/>`);
      const ec = this.color(e.color, e.colorVar);
      prim.push(`<feFlood flood-color="${rgb(ec)}" flood-opacity="${n3(ec.a ?? 0.25)}"/>`);
      prim.push(`<feComposite in2="${id}o${i}" operator="in" result="${id}d${i}"/>`);
      merge.push(`${id}d${i}`);
    });
    merge.push('SourceGraphic');
    inners.forEach((e, i) => {
      prim.push(`<feComponentTransfer in="SourceAlpha" result="${id}v${i}"><feFuncA type="table" tableValues="1 0"/></feComponentTransfer>`);
      let src = `${id}v${i}`;
      if (e.spread) { prim.push(`<feMorphology in="${src}" operator="dilate" radius="${n3(Math.abs(e.spread))}" result="${id}w${i}"/>`); src = `${id}w${i}`; }
      prim.push(`<feGaussianBlur in="${src}" stdDeviation="${n3((e.radius || 0) * SHADOW_SCALE)}"/>`);
      prim.push(`<feOffset dx="${n3(e.offset?.x || 0)}" dy="${n3(e.offset?.y || 0)}" result="${id}x${i}"/>`);
      const ic = this.color(e.color, e.colorVar);
      prim.push(`<feFlood flood-color="${rgb(ic)}" flood-opacity="${n3(ic.a ?? 0.25)}"/>`);
      prim.push(`<feComposite in2="${id}x${i}" operator="in"/>`);
      prim.push(`<feComposite in2="SourceAlpha" operator="in" result="${id}n${i}"/>`);
      merge.push(`${id}n${i}`);
    });
    prim.push(`<feMerge result="${id}all">${merge.map(m => `<feMergeNode in="${m}"/>`).join('')}</feMerge>`);
    if (blur) prim.push(`<feGaussianBlur in="${id}all" stdDeviation="${n3((blur.radius || 0) * BLUR_SCALE)}"/>`);
    this.defs.push(`<filter id="${id}" filterUnits="userSpaceOnUse" x="${n3(-pad)}" y="${n3(-pad)}" width="${n3(w + 2 * pad)}" height="${n3(h + 2 * pad)}" color-interpolation-filters="sRGB">${prim.join('')}</filter>`);
    return id;
  }
}

const BLEND = { MULTIPLY: 'multiply', SCREEN: 'screen', OVERLAY: 'overlay', DARKEN: 'darken', LIGHTEN: 'lighten', COLOR_DODGE: 'color-dodge', COLOR_BURN: 'color-burn', HARD_LIGHT: 'hard-light', SOFT_LIGHT: 'soft-light', DIFFERENCE: 'difference', EXCLUSION: 'exclusion', HUE: 'hue', SATURATION: 'saturation', COLOR: 'color', LUMINOSITY: 'luminosity' };

/** Axis-aligned bounds (root space) of a w×h box under matrix M, grown by `pad`. */
function bounds(M, w, h, pad = 0) {
  const pts = [apply(M, -pad, -pad), apply(M, w + pad, -pad), apply(M, -pad, h + pad), apply(M, w + pad, h + pad)];
  return { x0: Math.min(...pts.map(p => p[0])), y0: Math.min(...pts.map(p => p[1])), x1: Math.max(...pts.map(p => p[0])), y1: Math.max(...pts.map(p => p[1])) };
}
const intersect = (a, b) => !a ? b : { x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) };
/** How far a layer can paint outside its box: strokes, shadows, blurs (glyph overhang for text). */
function outset(n) {
  let pad = (n.strokeWeight || 0) * 2 + 2;
  for (const e of n.effects || []) if (e.visible !== false) pad = Math.max(pad, (e.radius || 0) * 1.5 + Math.abs(e.spread || 0) + Math.max(Math.abs(e.offset?.x || 0), Math.abs(e.offset?.y || 0)));
  if (n.type === 'TEXT') pad += (n.fontSize || 16);
  return pad;
}

/** Corner radii [tl, tr, br, bl], clamped like Figma does. */
export function radii(n) {
  const w = n.size?.x || 0, h = n.size?.y || 0;
  let r = n.rectangleCornerRadiiIndependent
    ? [n.rectangleTopLeftCornerRadius, n.rectangleTopRightCornerRadius, n.rectangleBottomRightCornerRadius, n.rectangleBottomLeftCornerRadius].map(v => v || 0)
    : [n.cornerRadius || 0, n.cornerRadius || 0, n.cornerRadius || 0, n.cornerRadius || 0];
  const max = Math.min(w, h) / 2;
  return r.map(v => Math.max(0, Math.min(v, max)));
}

function roundedRect(w, h, [tl, tr, br, bl]) {
  if (!tl && !tr && !br && !bl) return `M0 0H${n3(w)}V${n3(h)}H0Z`;
  return `M${n3(tl)} 0H${n3(w - tr)}${tr ? `A${n3(tr)} ${n3(tr)} 0 0 1 ${n3(w)} ${n3(tr)}` : ''}V${n3(h - br)}${br ? `A${n3(br)} ${n3(br)} 0 0 1 ${n3(w - br)} ${n3(h)}` : ''}H${n3(bl)}${bl ? `A${n3(bl)} ${n3(bl)} 0 0 1 0 ${n3(h - bl)}` : ''}V${n3(tl)}${tl ? `A${n3(tl)} ${n3(tl)} 0 0 1 ${n3(tl)} 0` : ''}Z`;
}
