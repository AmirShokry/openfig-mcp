// High-level, LLM-oriented API over a .fig file.
import { mkdirSync, writeFileSync, copyFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { tmpdir } from 'os';
import { loadFig } from './doc.mjs';
import { Converter, variantStates, animationLoops, keyOf, AUTO_NAME } from './convert.mjs';
import { toHtml, countNodes } from './html.mjs';
import { TokenRegistry } from './tokens.mjs';
import { nodeToSvg, svgToPng } from './render.mjs';
import { fontReport, previewFonts, fontWarning, locateFonts, fontFaceCss, fontDirs } from './fonts.mjs';
import { gid, idOf, r2, slug, parseNodeRef, normalizeRef, safePath, log } from './util.mjs';

/** Root folder for exports when no outDir is given. */
export const exportRoot = () => process.env.OPENFIG_MCP_EXPORT_DIR || join(tmpdir(), 'openfig-mcp');

const DEVICE = /iphone|android|pixel|galaxy|macbook|desktop|ipad|tablet|mobile|laptop|surface|\bweb\b|screen|landing|homepage|page\b/i;
const STD_WIDTHS = [320, 360, 375, 390, 393, 402, 414, 428, 430, 440, 744, 768, 800, 820, 834, 1024, 1080, 1194, 1280, 1366, 1440, 1512, 1536, 1600, 1728, 1920];
function isScreenLike(n) {
  if (n.type !== 'FRAME' || !n.size) return false;
  if (DEVICE.test(n.name)) return true;
  return STD_WIDTHS.some(w => Math.abs(n.size.x - w) < 1) && n.size.y >= 560;
}
function hasScreenInside(doc, n, depth) {
  for (const k of doc.children(n)) {
    if (!['FRAME', 'SECTION', 'GROUP'].includes(k.type) || k.visible === false) continue;
    if (isScreenLike(k)) return true;
    if (depth > 1 && hasScreenInside(doc, k, depth - 1)) return true;
  }
  return false;
}

/**
 * Names the icons inside each component instance (spec.component.icons), whether or not the component
 * exposes them as a property (a star button has no "Icon" property, but its icon is still the "star"
 * component). Returns component name -> Set of icon names.
 */
function nameIcons(spec) {
  const byComponent = new Map();
  // an icon: an SVG export of icon size (not a line, divider, illustration or wide logo)
  const isIcon = k => {
    if (!k.asset || k.assetKind !== 'svg' || !k._fig) return false;
    const { w, h } = k._fig, big = Math.max(w, h), small = Math.min(w, h);
    return big <= 64 && small >= 2 && big / small <= 3;
  };
  // its name: the component it is, else the layer's own name; "Vector", "Frame 12"… say nothing
  const nameOf = k => [k.component?.name, k.name].find(x => x && !AUTO_NAME.test(x));
  // an instance exported whole (an icon button) also names the icon set through its icon-swap properties
  const label = k => { const swaps = (k.component?.props?._swaps || []).map(p => k.component.props[p]).filter(Boolean); return `${nameOf(k)}${swaps.length ? ` (${swaps.join(', ')})` : ''}`; };
  const visit = s => {
    if (s.component && !s.asset) {
      const icons = [];
      const walk = c => { for (const k of c.children || []) { if (isIcon(k)) { if (nameOf(k) && nameOf(k) !== s.component.name) icons.push(label(k)); } else if (!k.component) walk(k); } };
      walk(s);
      if (icons.length) {
        s.component.icons = [...new Set(icons)];
        const set = byComponent.get(s.component.name) || byComponent.set(s.component.name, new Set()).get(s.component.name);
        s.component.icons.forEach(i => set.add(i));
      }
    }
    (s.children || []).forEach(visit);
  };
  visit(spec);
  return byComponent;
}

// a layer entirely outside a frame that clips its content (and doesn't scroll): Figma never shows it
function clippedAway(root, c) {
  const ov = root.style?.overflow || '';
  if (!/hidden|clip/.test(ov) || /auto|scroll/.test(ov) || !root._fig || !c._fig) return false;
  const W = root._fig.w, H = root._fig.h, b = c._fig;
  return b.x >= W || b.y >= H || b.x + b.w <= 0 || b.y + b.h <= 0;
}

export class FigFile {
  static async open(path) { return new FigFile(await loadFig(path)); }
  constructor(doc) { this.doc = doc; }
  get path() { return this.doc.path; }

  // ------------------------------------------------------------ discovery
  /** Top-level design frames per page (screens, components, sections). */
  listFrames({ page, query, includeComponents = true } = {}) {
    const doc = this.doc, out = [];
    const q = query && query.toLowerCase();
    for (const pg of doc.pages()) {
      if (page && pg.name.toLowerCase() !== String(page).toLowerCase() && idOf(pg) !== page) continue;
      const walk = (parent, depth, section, ox = 0, oy = 0) => {
        for (const c of doc.children(parent)) {
          if (c.visible === false) continue;
          // where it is on the canvas (sections and wrappers move what they hold)
          const x = ox + (c.transform?.m02 || 0), y = oy + (c.transform?.m12 || 0);
          if (c.type === 'SECTION') { walk(c, depth + 1, c.name, x, y); continue; }
          if (!['FRAME', 'SYMBOL', 'GROUP', 'INSTANCE'].includes(c.type) || !c.size) continue;
          const kids = doc.children(c);
          // "presentation wrappers": frames that hold device/screen frames (boards, mockup slides)
          const wrapper = c.type !== 'SYMBOL' && c.type !== 'INSTANCE' && !c.isStateGroup && depth < 5 && !isScreenLike(c) && hasScreenInside(doc, c, 2);
          if (wrapper) { walk(c, depth + 1, section || c.name, x, y); continue; }
          const kind = c.isStateGroup ? 'component-set' : c.type === 'SYMBOL' ? 'component' : c.type === 'INSTANCE' ? 'instance' : isScreenLike(c) || (c.size.x >= 320 && c.size.y >= 480) ? 'screen' : 'frame';
          if (!includeComponents && kind.startsWith('component')) continue;
          const item = { id: idOf(c), name: c.name, kind, page: pg.name, group: section || undefined, size: `${Math.round(c.size.x)}x${Math.round(c.size.y)}`, at: `${Math.round(x)},${Math.round(y)}`, children: kids.length };
          const links = prototypeLinks(doc, c);
          if (links) item.links = links;
          if (c.prototypeStartingPoint) item.flowStart = c.prototypeStartingPoint.name || true;
          if (q && !`${c.name} ${section || ''} ${pg.name}`.toLowerCase().includes(q)) continue;
          out.push(item);
        }
      };
      walk(pg, 0, null);
    }
    return out;
  }

  /** Resolve an id ("1:23"), Figma URL (node-id=1-23) or a (fuzzy) name to a node. */
  /**
   * Resolve a reference to { node, ctx }. Figma instance-path ids ("I1:2;3:4;5:6": an instance, then
   * the override keys of nested layers) are walked through the instances, so the layer keeps every
   * override and property value it has in the design.
   */
  locate(ref) {
    if (ref && typeof ref === 'object') return { node: ref.node || ref, ctx: ref.ctx };
    const m = normalizeRef(ref).match(/^I(\d+:\d+(?:;\d+:\d+)+)$/);
    if (!m) return { node: this.findNode(ref), ctx: undefined };
    const [first, ...keys] = m[1].split(';');
    const doc = this.doc, conv = new Converter(doc);
    let raw = doc.node(first);
    if (!raw) throw this.missingNode(first, ref);
    let ctx = { levels: [], props: new Map() };
    for (const key of keys) {
      const n = conv.applyContext(raw, ctx);
      const sym = n.type === 'INSTANCE' && doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
      if (!sym) throw new Error(`${ref}: ${idOf(raw)} is not an instance`);
      const childCtx = conv.enterInstance(raw, conv.instanceNode(raw, n, sym), sym, ctx).childCtx;
      // the next key is a layer somewhere inside this instance's component (not inside nested instances)
      let found = null;
      const stack = [...doc.children(sym)];
      while (stack.length && !found) {
        const c = stack.shift();
        if (keyOf(c) === key || idOf(c) === key) found = c;
        else if (c.type !== 'INSTANCE') stack.push(...doc.children(c));
      }
      if (!found) throw new Error(`${ref}: no layer ${key} inside ${n.name}`);
      raw = found; ctx = childCtx;
    }
    return { node: raw, ctx };
  }

  /** The error for an id the file doesn't have: most often a link to another file, or to a newer version than the saved copy. */
  missingNode(id, ref) {
    const slug = String(ref).match(/figma\.com\/(?:design|file|proto|board|make)\/[^/]+\/([^/?#]+)/i)?.[1];
    let linked = null;
    try { linked = slug && decodeURIComponent(slug).replace(/-/g, ' ').trim(); } catch { linked = slug; }
    return new Error([
      `No node with id ${id} in "${this.doc.name}" (${this.doc.path}).`,
      linked && linked.toLowerCase() !== this.doc.name.toLowerCase() ? `The link is to the Figma file "${linked}".` : '',
      'The link may be to another Figma file, or to a newer version of this one than the saved .fig.',
      'If the user named the frame or layer, pass that name instead (search_nodes finds layers by name or text).',
      'Otherwise ask the user which .fig to use, or to save a fresh copy (File > Save local copy). Don\'t open the link itself.',
    ].filter(Boolean).join(' '));
  }

  findNode(ref) {
    const doc = this.doc;
    const inst = normalizeRef(ref).match(/^I[\d:;]+;(\d+:\d+)$/); // instance path: resolved with overrides by locate()
    if (inst) { try { return this.locate(ref).node; } catch { const n = doc.node(inst[1]); if (n) return n; } }
    const id = parseNodeRef(ref);
    if (id) { const n = doc.node(id); if (n) return n; throw this.missingNode(id, ref); }
    const s = String(ref).trim().toLowerCase();
    const pool = doc.nodes.filter(n => ['FRAME', 'SYMBOL', 'SECTION', 'INSTANCE', 'GROUP', 'CANVAS'].includes(n.type) && !doc.isInternal(n));
    const exact = pool.filter(n => n.name.toLowerCase() === s);
    const list = exact.length ? exact : pool.filter(n => n.name.toLowerCase().includes(s));
    if (!list.length) throw new Error(`No frame named "${ref}". Use list_frames to see available frames.`);
    // prefer top-level frames, then larger ones
    const top = this._top || (this._top = new Set(this.listFrames().map(f => f.id)));
    const rank = n => (top.has(idOf(n)) ? 0 : 1) * 1e9 - (n.size?.x || 0) * (n.size?.y || 0);
    list.sort((a, b) => rank(a) - rank(b));
    if (list.length > 1 && list[0].name === list[1].name && top.has(idOf(list[0])) === top.has(idOf(list[1]))) {
      const alts = list.slice(0, 8).map(n => `${idOf(n)} "${n.name}" (${doc.ancestors(n).slice(0, -1).map(p => p.name).join(' / ')})`).join('\n  ');
      throw new Error(`"${ref}" is ambiguous; pass an id instead:\n  ${alts}`);
    }
    return list[0];
  }

  search(query, { limit = 50, types } = {}) {
    const doc = this.doc, q = String(query).toLowerCase(), out = [];
    for (const n of doc.nodes) {
      if (doc.isInternal(n) || n.type === 'DOCUMENT') continue;
      if (types && !types.includes(n.type)) continue;
      const text = n.type === 'TEXT' ? n.textData?.characters || '' : '';
      if (!n.name.toLowerCase().includes(q) && !text.toLowerCase().includes(q)) continue;
      const path = doc.ancestors(n);
      out.push({ id: idOf(n), type: n.type, name: n.name, text: text && text !== n.name ? text.slice(0, 120) : undefined, page: path[0]?.name, frame: path.find((p, i) => i > 0 && ['FRAME', 'SYMBOL'].includes(p.type) && p !== n)?.name, path: path.slice(1, -1).map(p => p.name).join(' / ') });
      if (out.length >= limit) return out;
    }
    // Text inside instances comes from component properties and overrides ("Select module" on a
    // Button): search the resolved text of every top-level instance (ids are Figma instance paths)
    if (!types || types.includes('TEXT')) {
      const conv = new Converter(doc);
      const seen = new Set(out.map(o => o.text));
      const tops = doc.nodes.filter(n => n.type === 'INSTANCE' && !doc.isInternal(n) && !doc.ancestors(n).slice(0, -1).some(a => a.type === 'INSTANCE' || a.type === 'SYMBOL'));
      const walk = (raw, ctx, top, depth) => {
        if (out.length >= limit || depth > 30) return;
        const n = conv.applyContext(raw, ctx);
        if (n.visible === false) return;
        const id = ctx.idPrefix ? `${ctx.idPrefix};${keyOf(raw)}` : idOf(raw);
        if (n.type === 'TEXT') {
          const t = n.textData?.characters || '';
          if (t.toLowerCase().includes(q) && t !== raw.textData?.characters) {
            const path = doc.ancestors(top);
            out.push({ id, type: 'TEXT', name: n.name, text: t.slice(0, 120), page: path[0]?.name, frame: path.find((p, i) => i > 0 && ['FRAME', 'SYMBOL'].includes(p.type))?.name, path: `${path.slice(1).map(p => p.name).join(' / ')} (instance text)` });
          }
          return;
        }
        let kids = doc.children(raw), cc = ctx;
        if (n.type === 'INSTANCE') {
          const sym = doc.node(gid(n.overriddenSymbolID || n.symbolData?.symbolID));
          if (!sym) return;
          cc = conv.enterInstance(raw, conv.instanceNode(raw, n, sym), sym, ctx).childCtx;
          kids = doc.children(sym);
        }
        for (const k of kids) walk(k, cc, top, depth + 1);
      };
      for (const t of tops) { if (out.length >= limit) break; walk(t, { levels: [], props: new Map() }, t, 0); }
    }
    return out;
  }

  // ------------------------------------------------------------ tokens / components
  tokens() {
    const reg = new TokenRegistry(this.doc);
    return { ...reg.collect(), css: reg.toCss() };
  }

  components({ query } = {}) {
    const doc = this.doc, out = new Map();
    const usage = new Map();
    for (const n of doc.nodes) if (n.type === 'INSTANCE' && !doc.isInternal(n)) { const k = gid(n.symbolData?.symbolID); usage.set(k, (usage.get(k) || 0) + 1); }
    for (const sym of doc.nodes.filter(n => n.type === 'SYMBOL')) {
      const set = doc.componentSet(sym);
      const key = set ? idOf(set) : idOf(sym);
      if (!out.has(key)) {
        out.set(key, { id: key, name: set ? set.name : sym.name, kind: set ? 'component-set' : 'component', variants: 0, properties: {}, uses: 0, local: !doc.isInternal(sym), description: (set || sym).symbolDescription || undefined, interactive: false });
        for (const d of (set || sym).componentPropDefs || []) if (d.type !== 'VARIANT' && !d.isDeleted) out.get(key).properties[d.name.replace(/#.*$/, '')] = d.type;
      }
      const c = out.get(key);
      c.variants++; c.uses += usage.get(idOf(sym)) || 0;
      const vp = doc.variantProps(sym);
      if (vp) for (const [k, v] of Object.entries(vp)) { const arr = (c.properties[k] = Array.isArray(c.properties[k]) ? c.properties[k] : []); if (!arr.includes(v)) arr.push(v); }
      if (sym.prototypeInteractions?.length) c.interactive = true;
    }
    let list = [...out.values()].filter(c => c.uses > 0 || c.local);
    if (query) { const q = query.toLowerCase(); list = list.filter(c => c.name.toLowerCase().includes(q)); }
    return list.sort((a, b) => b.uses - a.uses);
  }

  // ------------------------------------------------------------ prototype
  flows() {
    const doc = this.doc;
    const starts = doc.nodes.filter(n => n.prototypeStartingPoint && !doc.isInternal(n)).map(n => ({ flow: n.prototypeStartingPoint.name, startId: idOf(n), start: n.name }));
    const conv = new Converter(doc);
    const edges = [];
    const screenOf = n => doc.ancestors(n).find(p => p.type === 'FRAME' && doc.parent(p)?.type !== 'FRAME') || doc.ancestors(n)[1];
    for (const n of doc.nodes) {
      if (!n.prototypeInteractions?.length || doc.isInternal(n)) continue;
      for (const ix of conv.interactionsOf(n) || []) {
        if (ix.action === 'SWAP_STATE') continue;
        edges.push({ fromScreen: screenOf(n)?.name, fromNode: `${n.name} (${idOf(n)})`, trigger: ix.trigger, action: ix.action, to: ix.target ? `${ix.target.name} (${ix.target.id})` : ix.url, transition: ix.transition, durationMs: ix.durationMs, overlay: ix.overlay, text: ix.text });
      }
    }
    return { starts, edges };
  }

  // ------------------------------------------------------------ frame export
  /**
   * Convert a frame/component/any node into an LLM-ready bundle.
   * Writes files to outDir, or by default to <OS temp>/openfig-mcp/<file>/<frame>-<id>
   * (OPENFIG_MCP_EXPORT_DIR overrides the root). Nothing is written into the workspace unless asked.
   */
  async getFrame(ref, { outDir, write = true, maxChars = 100000, render = true, textSizing = 'exact', roots = [] } = {}) {
    const doc = this.doc;
    const { node, ctx } = this.locate(ref);
    const conv = new Converter(doc, { textSizing });
    const t0 = Date.now();
    const spec = conv.build(node, null, ctx);
    if (!spec) throw new Error(`Node ${idOf(node)} is hidden`);
    const iconsByComponent = nameIcons(spec);
    const states = variantStates(doc, conv);
    const loops = animationLoops(states);
    const fonts = [...conv.fonts.values()];
    // fonts: found in <fig folder>/fonts, <workspace>/fonts, OPENFIG_MCP_FONT_DIRS or installed
    const fontOpts = { figPath: doc.path, roots };
    const requiredFonts = fontReport(fonts, fontOpts);
    const locatedFonts = locateFonts(fonts, fontOpts);
    // default: a per-file folder in the OS temp dir, never inside the user's workspace
    const dir = write ? resolve(outDir ? safePath(outDir) : join(exportRoot(), slug(basename(doc.path, '.fig')).slice(0, 40) || 'design', `${slug(node.name).slice(0, 40) || 'frame'}-${idOf(node).replace(':', '-')}`)) : null;
    // Render SVG assets up front so identical ones (the same icon used many times) share one file.
    const svgOut = new Map(); let svgFail = 0;
    if (dir) {
      const byContent = new Map(), alias = new Map();
      for (const [key, a] of conv.assets.svgs) {
        try {
          const svg = await nodeToSvg(doc, a.node, { raw: a.raw, ctx: a.ctx, conv, bake: a.bake });
          const norm = svg.replace(/\bf[0-9a-z]+_/g, '').replace(/ data-name="[^"]*"/g, ''); // ignore per-render ids / layer names
          const same = byContent.get(norm);
          if (same) { alias.set(`assets/${a.file}`, `assets/${same}`); conv.assets.svgs.delete(key); }
          else { byContent.set(norm, a.file); svgOut.set(a.file, svg); }
        } catch (e) { svgFail++; log(`svg export failed for ${a.node.name}: ${e.message}`); }
      }
      if (alias.size) {
        const remap = sp => { if (sp.asset && alias.has(sp.asset)) sp.asset = alias.get(sp.asset); for (const c of sp.children || []) remap(c); };
        remap(spec);
        for (const st of states) for (const ch of Object.values(st.changes || {})) for (const k of ['/* asset */', '/* asset before */']) if (alias.has(ch[k])) ch[k] = alias.get(ch[k]);
      }
    }
    // an icon "change" between two files with identical content is no change
    for (const st of states) {
      for (const [path, ch] of Object.entries(st.changes || {})) {
        const sameIcon = ch['/* asset */'] && ch['/* asset */'] === ch['/* asset before */'];
        if (sameIcon) { delete ch['/* asset */']; delete ch.color; }
        delete ch['/* asset before */'];
        if (!Object.keys(ch).length) delete st.changes[path];
      }
    }
    const full = toHtml(spec, { states });
    const tokensCss = conv.tokens.toCss({ onlyUsed: true });
    const files = {};
    const assetSummary = { images: conv.assets.images.size, svgs: dir ? svgOut.size : conv.assets.svgs.size, rasters: conv.assets.rasters.size };
    if (dir) {
      mkdirSync(join(dir, 'assets'), { recursive: true });
      for (const img of conv.assets.images.values()) if (!img.missing) writeFileSync(join(dir, 'assets', img.file), doc.readImage(img.hash));
      for (const [file, svg] of svgOut) writeFileSync(join(dir, 'assets', file), svg);
      for (const { file, node: n, raw, ctx } of conv.assets.rasters.values()) {
        try { writeFileSync(join(dir, 'assets', file), await svgToPng(await nodeToSvg(doc, n, { raw, ctx, conv }), { scale: 2, maxDim: 4096 })); } catch (e) { log(`raster export failed for ${n.name}: ${e.message}`); }
      }
      assetSummary.svgFailures = svgFail;
      const page = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${node.name}</title>\n<link rel="stylesheet" href="fonts.css">\n<link rel="stylesheet" href="tokens.css">\n<link rel="stylesheet" href="styles.css">\n</head>\n<body style="margin:0">\n${full.html}\n</body>\n</html>\n`;
      writeFileSync(join(dir, 'index.html'), page);
      // the design's fonts: copied next to the HTML and declared with @font-face
      const faces = fontFaceCss(locatedFonts);
      if (faces.copies.size) {
        mkdirSync(join(dir, 'assets', 'fonts'), { recursive: true });
        for (const [src, name] of faces.copies) { try { copyFileSync(src, join(dir, 'assets', 'fonts', name)); } catch (e) { log(`font copy failed: ${src}: ${e.message}`); } }
      }
      const missingFonts = requiredFonts.filter(r => !r.installed);
      const fontsNote = missingFonts.length ? `MISSING, using a system fallback until added: ${missingFonts.map(r => `${r.family} ${r.missing.join('/')}`).join(', ')}` : 'All found.';
      writeFileSync(join(dir, 'fonts.css'), `/* Fonts used by this design. ${fontsNote} */\n${faces.css}`);
      files.fonts = join(dir, 'fonts.css');
      writeFileSync(join(dir, 'styles.css'), full.css + '\n');
      writeFileSync(join(dir, 'tokens.css'), tokensCss);
      files.html = join(dir, 'index.html'); files.css = join(dir, 'styles.css'); files.tokens = join(dir, 'tokens.css'); files.assets = join(dir, 'assets');
      if (render) {
        try {
          const { buffers } = previewFonts(fonts, fontOpts);
          writeFileSync(join(dir, 'preview.png'), await svgToPng(await nodeToSvg(doc, node, { ctx }), { scale: 1, maxDim: 4096, fonts: buffers }));
          files.preview = join(dir, 'preview.png');
        } catch (e) { log(`preview render failed: ${e.message}`); }
      }
    }
    const meta = {
      file: doc.name, frame: { id: idOf(node), name: node.name, type: node.type, size: { width: r2(node.size?.x), height: r2(node.size?.y) }, page: doc.pageOf(node)?.name },
      stats: { ...conv.stats, cssClasses: full.classCount, ...assetSummary, ms: Date.now() - t0 },
      fonts: requiredFonts, fontWarning: fontWarning(requiredFonts, fontOpts), components: [...conv.components.values()].map(c => iconsByComponent.has(c.name) ? { ...c, icons: [...iconsByComponent.get(c.name)] } : c), states, animations: loops,
      interactions: conv.interactions.filter(i => !i.list.every(x => x.action === 'SWAP_STATE')).map(i => ({ node: i.node.name, id: i.node.id, interactions: i.list })),
      scrolling: scrollInfo(spec),
    };
    // a large frame is built and verified section by section
    meta.layout = { sections: buildSections(spec).length, large: full.html.length > 60000 || conv.stats.nodes > 800 };
    const summary = summarize(meta, files, dir);
    if (dir) { writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...meta, tree: spec }, null, 1)); writeFileSync(join(dir, 'DESIGN.md'), summary.split(dir).join('.')); files.spec = join(dir, 'spec.json'); files.design = join(dir, 'DESIGN.md'); }

    // Fit the inline HTML into the budget by collapsing deep subtrees.
    let html = full.html, depthUsed = Infinity;
    const budget = Math.max(4000, maxChars - summary.length - tokensCss.length - Math.min(full.css.length, maxChars / 3));
    if (html.length > budget) {
      for (let d = 12; d >= 1; d--) { const h = toHtml(spec, { states, maxDepth: d }).html; if (h.length <= budget || d === 1) { html = h; depthUsed = d; break; } }
    }
    let css = full.css;
    if (css.length > maxChars / 3) css = css.slice(0, maxChars / 3) + `\n/* … truncated; full stylesheet in ${files.css || 'styles.css'} */`;
    return { meta, spec, summary, html, css, tokensCss, fullHtml: full.html, fullCss: full.css, files, dir, truncatedDepth: depthUsed === Infinity ? null : depthUsed, sections: buildSections(spec).map(({ s: c, depth, parent }) => ({ id: c.id, name: c.name, type: c.type, depth, parent, nodes: countNodes(c), outside: clippedAway(spec, c), box: `${c.box.left ?? ''} ${c.box.top ?? ''} ${c.box.width ?? 'auto'}×${c.box.height ?? 'auto'}`.trim() })) };
  }

  /**
   * A compact outline of a frame's layer tree: one line per visible layer with its id, type, name, size and
   * position in the frame, auto layout, component/variant, icon or image, and text. `depth` limits nesting.
   */
  async outline(ref, { depth = Infinity } = {}) {
    const { node, ctx } = this.locate(ref);
    const oconv = new Converter(this.doc);
    const spec = oconv.build(node, null, ctx);
    if (!spec) throw new Error(`Node ${idOf(node)} is hidden`);
    nameIcons(spec);
    const links = new Map(oconv.interactions.map(i => [i.node.id, i.list]));
    const lines = [];
    let hidden = 0;
    const T = { FRAME: 'frame', GROUP: 'group', INSTANCE: 'instance', SYMBOL: 'component', TEXT: 'text', RECTANGLE: 'rect', ROUNDED_RECTANGLE: 'rect', ELLIPSE: 'ellipse', VECTOR: 'vector', LINE: 'line', BOOLEAN_OPERATION: 'boolean', SECTION: 'section', STAR: 'star', REGULAR_POLYGON: 'polygon' };
    // each layer's box in its parent, as Figma laid it out (rotated layers: the box they cover)
    const walk = (s, d, ox = 0, oy = 0) => {
      if (d > depth) { hidden += countNodes(s); return; }
      const f = s._fig, st = s.style || {};
      const b = d === 0 ? { x: 0, y: 0, w: f?.w, h: f?.h } : f && { x: ox + f.x, y: oy + f.y, w: f.w, h: f.h };
      const parts = [`${s.id}`, T[s.type] || s.type.toLowerCase(), `"${s.name}"`];
      if (b) parts.push(`${r2(b.w)}×${r2(b.h)} @${r2(b.x)},${r2(b.y)}${s.box?.transform ? ' rotated' : ''}`);
      const short = v => String(v).replace(/var\((--[\w-]+)(, [^)]*)?\)/g, '$1');
      const pad = st.padding && (p => p.every(x => x === p[0]) ? p[0] : p.join(' '))(short(st.padding).split(' '));
      const clip = v => { const t = (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' '); return t.length > 30 ? `"${t.slice(0, 28)}…"` : t; };
      if (st.display === 'flex' || st.display === 'grid') parts.push(`[${st.display === 'grid' ? 'grid' : st['flex-direction'] === 'column' ? 'column' : 'row'}${st.gap ? ` gap ${short(st.gap)}` : ''}${pad ? ` pad ${pad}` : ''}${st['flex-wrap'] ? ' wrap' : ''}]`);
      if (s.box?.position === 'absolute' && d > 0) parts.push('absolute');
      if (s.component) parts.push(`<${s.component.name}${s.component.variant ? ` ${Object.entries(s.component.variant).map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}${s.component.props ? ` {${Object.entries(s.component.props).map(([k, v]) => `${k}: ${clip(v)}`).join(', ')}}` : ''}>`);
      if (s.component?.icons) parts.push(`icons: ${s.component.icons.join(', ')}`);
      if (s.asset) parts.push(s.assetKind === 'svg' ? 'icon/vector (svg)' : 'image (png)');
      if (s.image) parts.push('image');
      if (s.type === 'TEXT') parts.push(JSON.stringify(s.text.length > 60 ? s.text.slice(0, 57) + '…' : s.text) + (s.textInk ? ` (text ${s.textInk.width}px wide)` : ''));
      const ln = links.get(s.id);
      if (ln?.length) parts.push(ln.slice(0, 3).map(x => `→ ${x.text.length > 90 ? x.text.slice(0, 88) + '…' : x.text}`).join('; ') + (ln.length > 3 ? ` …+${ln.length - 3}` : ''));
      lines.push(`${'  '.repeat(d)}${parts.join('  ')}`);
      if (!s.asset) for (const c of s.children || []) walk(c, d + 1, b?.x ?? ox, b?.y ?? oy);
    };
    walk(spec, 0);
    if (hidden) lines.push(`… ${hidden} deeper layer(s) not shown (raise depth, or call get_outline on a layer's id)`);
    return { text: lines.join('\n'), nodes: lines.length, frame: { id: idOf(node), name: node.name, size: { width: r2(node.size?.x), height: r2(node.size?.y) } } };
  }

  /** PNG preview of a node. */
  async render(ref, { scale = 1, maxDim = 2000, roots = [] } = {}) {
    const { node, ctx } = this.locate(ref);
    const conv = new Converter(this.doc); conv.build(node, null, ctx);
    const fontOpts = { figPath: this.doc.path, roots };
    const report = fontReport([...conv.fonts.values()], fontOpts);
    const { buffers, fallback } = previewFonts([...conv.fonts.values()], fontOpts);
    const png = await svgToPng(await nodeToSvg(this.doc, node, { ctx }), { scale, maxDim, fonts: buffers });
    return { png, node: { id: idOf(node), name: node.name, size: node.size }, fonts: report, fallbackFont: fallback, fontWarning: fontWarning(report, fontOpts) };
  }

  /**
   * Fonts a frame (or the whole file) needs, and which font file was found for each.
   * @returns {{ fonts: object[], located: object[], dirs: object, warning: string|null }}
   */
  checkFonts(ref, { roots = [] } = {}) {
    let fonts;
    if (ref) {
      const { node, ctx } = this.locate(ref);
      const conv = new Converter(this.doc); conv.build(node, null, ctx);
      fonts = [...conv.fonts.values()];
    } else {
      const seen = new Map();
      const add = f => { if (f?.family) seen.set(`${f.family}|${f.style}`, { family: f.family, style: f.style, postscript: f.postscript || undefined }); };
      for (const n of this.doc.nodes) {
        if (n.type !== 'TEXT' || this.doc.isInternal(n)) continue;
        add(n.fontName);
        for (const o of n.textData?.styleOverrideTable || []) add(o.fontName);
      }
      fonts = [...seen.values()];
    }
    const opts = { figPath: this.doc.path, roots };
    const report = fontReport(fonts, opts);
    return { fonts: report, located: locateFonts(fonts, opts), dirs: fontDirs(this.doc.path, roots), warning: fontWarning(report, opts) };
  }

  /** Export a single node (icon/vector/illustration) as SVG text. */
  async svg(ref) { const { node, ctx } = this.locate(ref); return nodeToSvg(this.doc, node, { ctx }); }
}

/**
 * The parts to build one by one: the frame's children, where a wrapper that holds most of the frame
 * (a "Content" frame around every section) is replaced by its own children.
 */
function buildSections(spec) {
  const area = (spec._fig?.w || 0) * (spec._fig?.h || 0);
  const out = [];
  const add = (list, depth, parent) => {
    for (const s of list) {
      const a = (s._fig?.w || 0) * (s._fig?.h || 0);
      if (depth < 3 && area && a >= area * 0.5 && (s.children || []).length >= 2 && !s.component) add(s.children, depth + 1, s.name);
      else out.push({ s, depth, parent });
    }
  };
  add(spec.children || [], 0, null);
  return out;
}

function scrollInfo(spec) {
  const out = [];
  const walk = s => {
    const ov = s.style?.overflow;
    if (ov && /auto/.test(ov)) out.push({ id: s.id, name: s.name, kind: ov === 'hidden auto' ? 'scrolls vertically' : ov === 'auto hidden' ? 'scrolls horizontally' : 'scrolls both ways' });
    if (s.scroll) out.push({ id: s.id, name: s.name, kind: s.scroll === 'sticky' ? 'sticky — sticks once scrolled to (position: sticky)' : 'fixed — stays in place while the parent scrolls (position: fixed/sticky)' });
    (s.children || []).forEach(walk);
  };
  walk(spec);
  return out;
}

function fmtVariant(v) { return v ? Object.entries(v).map(([k, x]) => `${k}=${x}`).join(', ') : ''; }

/** How many prototype links (navigation, overlays, back, scroll) a node and its layers have; component state changes not counted. */
function prototypeLinks(doc, node) {
  let n = 0;
  const st = [node];
  while (st.length) {
    const x = st.pop();
    for (const it of x.prototypeInteractions || []) if (!it.isDeleted) for (const a of it.actions || []) if (a.navigationType !== 'SWAP_STATE') n++;
    st.push(...doc.children(x));
  }
  return n;
}

export function summarize(meta, files, dir) {
  const L = [];
  const f = meta.frame;
  L.push(`# ${f.name}  (${f.type} ${f.id}, ${f.size.width}×${f.size.height}px, page "${f.page}", file "${meta.file}")`);
  L.push(`Nodes: ${meta.stats.nodes} visible (${meta.stats.hidden} hidden skipped) · text ${meta.stats.text} · component instances ${meta.stats.instances} · images ${meta.stats.images ? meta.stats.images + ' fills' : 0} · icons/vectors ${meta.stats.svgs}${meta.stats.rasters ? ` · masked groups ${meta.stats.rasters}` : ''}`);
  if (dir) {
    L.push(`\n## Files (written to disk)`);
    L.push(`- ${dir}`);
    L.push(`  - index.html — absolutely/flex positioned HTML reproduction (open in a browser)\n  - styles.css — one class per unique style + :hover/:active state rules\n  - fonts.css — @font-face rules for the design's fonts (files in assets/fonts)\n  - tokens.css — CSS variables for the design tokens used\n  - assets/ — ${meta.stats.images} image file(s), ${meta.stats.svgs} SVG icon(s)\n  - preview.png — rendering of the frame for visual reference\n  - spec.json — full machine-readable tree (box, style, text runs, constraints, interactions)`);
  }
  if (meta.fonts.length) {
    const missing = meta.fonts.filter(f => !f.installed);
    L.push(missing.length ? `\n## Fonts — ⚠ ${missing.length} missing (system fallback used; tell the user when you finish)` : `\n## Fonts (all found, included in the export via fonts.css)`);
    for (const ft of meta.fonts) {
      const found = (ft.files || []).map(f => f.split(/[\\/]/).pop()).join(', ');
      L.push(`- **${ft.family}** — ${ft.styles.join(', ')} (weights ${ft.weights.join(', ')})${ft.installed ? ` — found: ${found}` : ` — **missing: ${ft.missing.join(', ')}**${found ? ` (found: ${found})` : ''}`}`);
    }
    if (missing.length && meta.fontWarning) L.push('', meta.fontWarning);
  }
  if (meta.components.length) {
    L.push(`\n## Components used`);
    const byName = new Map();
    for (const c of meta.components) { if (!byName.has(c.name)) byName.set(c.name, { uses: 0, variants: new Set(), icons: new Set(), ids: new Set(), changes: new Map() }); const e = byName.get(c.name); e.uses += c.uses; for (const [k, v] of Object.entries(c.changes || {})) { const x = e.changes.get(k) || { count: 0, ids: [] }; x.count += v.count; x.ids.push(...v.ids); e.changes.set(k, x); } e.ids.add(c.setId || c.symbolId); if (c.variant) e.variants.add(fmtVariant(c.variant)); (c.icons || []).forEach(i => e.icons.add(i)); }
    const changed = [...byName.values()].some(e => e.changes.size);
    if (changed) L.push('"changed per use": what instances change compared with their component (text, fills, swaps, hidden layers …), and in how many of its uses. A change most uses make is a prop of the component; a one-off belongs to that use. Each instance\'s changes, with values, are in spec.json (component.changes).');
    for (const [name, e] of [...byName].sort((a, b) => b[1].uses - a[1].uses)) {
      L.push(`- ${name} ×${e.uses} (${[...e.ids].join(', ')})${e.variants.size ? ` — ${[...e.variants].slice(0, 4).join(' | ')}${e.variants.size > 4 ? ` | …+${e.variants.size - 4}` : ''}` : ''}${e.icons.size ? ` — icons: ${[...e.icons].slice(0, 8).join(', ')}${e.icons.size > 8 ? ` …+${e.icons.size - 8}` : ''}` : ''}`);
      if (e.changes.size) { const list = [...e.changes].sort((a, b) => b[1].count - a[1].count); L[L.length - 1] += `\n  changed per use: ${list.slice(0, 10).map(([k, v]) => `${k} ${v.count}/${e.uses}${v.count <= 3 ? ` (${v.ids.slice(0, 3).join(', ')})` : ''}`).join(' · ')}${list.length > 10 ? ` · …+${list.length - 10}` : ''}`; }
    }
  }
  const changeText = s => {
    const ch = Object.entries(s.changes).map(([p, c]) => `${p}: ${Object.entries(c).filter(([k]) => !k.startsWith('/*')).map(([k, v]) => `${k} → ${v}`).join('; ')}`).filter(x => !x.endsWith(': ')).join(' | ');
    return [ch && ch.slice(0, 400), s.shows && `shows ${s.shows.map(x => `"${x}"`).join(', ')}`, s.hides && `hides ${s.hides.map(x => `"${x}"`).join(', ')}`].filter(Boolean).join(' · ') || 'no visual change';
  };
  const timing = s => `${s.transition && s.transition !== 'INSTANT_TRANSITION' ? s.transition.toLowerCase().replace(/_/g, ' ') : 'instant'}${s.durationMs ? ' ' + s.durationMs + 'ms' : ''}${s.easing ? ' ' + s.easing : ''}`;
  const css = meta.states.filter(s => s.pseudo);
  if (css.length) {
    L.push(`\n## Interactive states → CSS (rules are in styles.css)`);
    L.push(`Pseudo-classes come from prototype interactions ("while hovering/pressing") and from variant naming (State=Hover/Focused/Disabled, Selected=True …).`);
    for (const s of css) L.push(`- ${s.component} [${fmtVariant(s.from)}] \`${s.pseudo.join('`, `')}\` → [${fmtVariant(s.to)}]${s.toId ? ` (${s.toId})` : ''}${s.source === 'variant-naming' ? ' (variant naming)' : ` (${timing(s)})`}: ${changeText(s)}`);
  }
  const jsStates = meta.states.filter(s => !s.pseudo && s.trigger !== 'AFTER_TIMEOUT');
  if (jsStates.length) {
    L.push(`\n## State changes that need JavaScript (click / toggle / key / drag)`);
    L.push('Each target state is a variant of the component (its id in parentheses): get_frame that id for the state\'s whole layout and content (a menu, a search field, an expanded panel), build it, and verify it with steps that reach it.');
    for (const s of jsStates) L.push(`- ${s.component} [${fmtVariant(s.via || s.from)}] on ${s.triggerText || s.trigger} → [${fmtVariant(s.to)}]${s.toId ? ` (${s.toId})` : ''} (${timing(s)}): ${changeText(s)}`);
  }
  if (meta.animations.length) {
    L.push(`\n## Auto-playing animations (timed variant loops — carousels, marquees, loaders)`);
    for (const a of meta.animations) L.push(`- ${a.component}: ${a.steps.map(s => `[${fmtVariant(s.from)}] —${s.afterMs ?? 0}ms→ [${fmtVariant(s.to)}] (${timing(s)})`).join(' ; ')}`);
  }
  if (meta.interactions.length) {
    L.push(`\n## Interactions (navigation, overlays/modals, scroll-to, links, variables, conditionals)`);
    let n = 0;
    for (const i of meta.interactions) for (const x of i.interactions) {
      if (x.action === 'SWAP_STATE') continue;
      if (++n > 80) break;
      L.push(`- "${i.node}" (${i.id}): ${x.text}`);
    }
    if (n > 80) L.push(`- … more in spec.json`);
  }
  if (meta.scrolling?.length) {
    L.push(`\n## Scrolling`);
    for (const s of meta.scrolling) L.push(`- "${s.name}" (${s.id}): ${s.kind}`);
  }
  return L.join('\n') + '\n';
}
