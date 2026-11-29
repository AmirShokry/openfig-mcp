// High-level, LLM-oriented API over a .fig file.
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { loadFig } from './doc.mjs';
import { Converter, variantStates, animationLoops } from './convert.mjs';
import { toHtml, countNodes } from './html.mjs';
import { TokenRegistry } from './tokens.mjs';
import { nodeToSvg, svgToPng } from './render.mjs';
import { fontReport, previewFonts, fontWarning } from './fonts.mjs';
import { gid, idOf, r2, slug, parseNodeRef, log } from './util.mjs';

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
      const walk = (parent, depth, section) => {
        for (const c of doc.children(parent)) {
          if (c.visible === false) continue;
          if (c.type === 'SECTION') { walk(c, depth + 1, c.name); continue; }
          if (!['FRAME', 'SYMBOL', 'GROUP'].includes(c.type) || !c.size) continue;
          const kids = doc.children(c);
          // "presentation wrappers": frames that hold device/screen frames (boards, mockup slides)
          const wrapper = c.type !== 'SYMBOL' && !c.isStateGroup && depth < 5 && !isScreenLike(c) && hasScreenInside(doc, c, 2);
          if (wrapper) { walk(c, depth + 1, section || c.name); continue; }
          const kind = c.isStateGroup ? 'component-set' : c.type === 'SYMBOL' ? 'component' : isScreenLike(c) || (c.size.x >= 320 && c.size.y >= 480) ? 'screen' : 'frame';
          if (!includeComponents && kind.startsWith('component')) continue;
          const item = { id: idOf(c), name: c.name, kind, page: pg.name, group: section || undefined, size: `${Math.round(c.size.x)}x${Math.round(c.size.y)}`, children: kids.length };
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
  findNode(ref) {
    const doc = this.doc;
    const inst = String(ref).trim().match(/^I[\d:;]+;(\d+:\d+)$/); // Figma instance-path id "I1:2;3:4"
    if (inst) { const n = doc.node(inst[1]); if (n) return n; }
    const id = parseNodeRef(ref);
    if (id) { const n = doc.node(id); if (n) return n; throw new Error(`No node with id ${id} in ${doc.name}`); }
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
      if (out.length >= limit) break;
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
   * Writes files when outDir is given (or write=true -> default dir next to the .fig).
   */
  async getFrame(ref, { outDir, write = true, maxChars = 40000, render = true, pinTextBoxes = false } = {}) {
    const doc = this.doc;
    const node = typeof ref === 'object' ? ref : this.findNode(ref);
    const conv = new Converter(doc, { pinTextBoxes });
    const t0 = Date.now();
    const spec = conv.build(node);
    if (!spec) throw new Error(`Node ${idOf(node)} is hidden`);
    const states = variantStates(doc, conv);
    const loops = animationLoops(states);
    const fonts = [...conv.fonts.values()];
    const requiredFonts = fontReport(fonts);
    const full = toHtml(spec, { states });
    const tokensCss = conv.tokens.toCss({ onlyUsed: true });
    const dir = write ? resolve(outDir || join(dirname(doc.path), 'figma-export', `${slug(node.name) || 'frame'}-${idOf(node).replace(':', '-')}`)) : null;
    const files = {};
    const assetSummary = { images: conv.assets.images.size, svgs: conv.assets.svgs.size, rasters: conv.assets.rasters.size };
    if (dir) {
      mkdirSync(join(dir, 'assets'), { recursive: true });
      for (const img of conv.assets.images.values()) if (!img.missing) writeFileSync(join(dir, 'assets', img.file), doc.readImage(img.hash));
      let svgFail = 0;
      for (const { file, node: n, raw, ctx } of conv.assets.svgs.values()) {
        try { writeFileSync(join(dir, 'assets', file), await nodeToSvg(doc, n, { raw, ctx, conv })); } catch (e) { svgFail++; log(`svg export failed for ${n.name}: ${e.message}`); }
      }
      for (const { file, node: n, raw, ctx } of conv.assets.rasters.values()) {
        try { writeFileSync(join(dir, 'assets', file), await svgToPng(await nodeToSvg(doc, n, { raw, ctx, conv }), { scale: 2, maxDim: 4096 })); } catch (e) { log(`raster export failed for ${n.name}: ${e.message}`); }
      }
      assetSummary.svgFailures = svgFail;
      const page = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${node.name}</title>\n${requiredFonts.length ? `<!-- Fonts required (not bundled): ${requiredFonts.map(r => `${r.family} ${r.weights.join('/')}`).join(', ')} -->\n` : ''}<link rel="stylesheet" href="tokens.css">\n<link rel="stylesheet" href="styles.css">\n</head>\n<body style="margin:0">\n${full.html}\n</body>\n</html>\n`;
      writeFileSync(join(dir, 'index.html'), page);
      writeFileSync(join(dir, 'styles.css'), full.css + '\n');
      writeFileSync(join(dir, 'tokens.css'), tokensCss);
      files.html = join(dir, 'index.html'); files.css = join(dir, 'styles.css'); files.tokens = join(dir, 'tokens.css'); files.assets = join(dir, 'assets');
      if (render) {
        try {
          const { buffers } = previewFonts(fonts);
          writeFileSync(join(dir, 'preview.png'), await svgToPng(await nodeToSvg(doc, node), { scale: 1, maxDim: 4096, fonts: buffers }));
          files.preview = join(dir, 'preview.png');
        } catch (e) { log(`preview render failed: ${e.message}`); }
      }
    }
    const meta = {
      file: doc.name, frame: { id: idOf(node), name: node.name, type: node.type, size: { width: r2(node.size?.x), height: r2(node.size?.y) }, page: doc.pageOf(node)?.name },
      stats: { ...conv.stats, cssClasses: full.classCount, ...assetSummary, ms: Date.now() - t0 },
      fonts: requiredFonts, fontWarning: fontWarning(requiredFonts), components: [...conv.components.values()], states, animations: loops,
      interactions: conv.interactions.filter(i => !i.list.every(x => x.action === 'SWAP_STATE')).map(i => ({ node: i.node.name, id: i.node.id, interactions: i.list })),
      scrolling: scrollInfo(spec),
    };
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
    return { meta, spec, summary, html, css, tokensCss, fullHtml: full.html, fullCss: full.css, files, dir, truncatedDepth: depthUsed === Infinity ? null : depthUsed, sections: (spec.children || []).map(c => ({ id: c.id, name: c.name, type: c.type, nodes: countNodes(c), box: `${c.box.left ?? ''} ${c.box.top ?? ''} ${c.box.width ?? 'auto'}×${c.box.height ?? 'auto'}`.trim() })) };
  }

  /** PNG preview of a node. */
  async render(ref, { scale = 1, maxDim = 2000 } = {}) {
    const node = typeof ref === 'object' ? ref : this.findNode(ref);
    const conv = new Converter(this.doc); conv.build(node);
    const report = fontReport([...conv.fonts.values()]);
    const { buffers, fallback } = previewFonts([...conv.fonts.values()]);
    const png = await svgToPng(await nodeToSvg(this.doc, node), { scale, maxDim, fonts: buffers });
    return { png, node: { id: idOf(node), name: node.name, size: node.size }, fonts: report, fallbackFont: fallback, fontWarning: fontWarning(report) };
  }

  /** Export a single node (icon/vector/illustration) as SVG text. */
  async svg(ref) { const node = typeof ref === 'object' ? ref : this.findNode(ref); return nodeToSvg(this.doc, node); }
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

export function summarize(meta, files, dir) {
  const L = [];
  const f = meta.frame;
  L.push(`# ${f.name}  (${f.type} ${f.id}, ${f.size.width}×${f.size.height}px, page "${f.page}", file "${meta.file}")`);
  L.push(`Nodes: ${meta.stats.nodes} visible (${meta.stats.hidden} hidden skipped) · text ${meta.stats.text} · component instances ${meta.stats.instances} · images ${meta.stats.images ? meta.stats.images + ' fills' : 0} · icons/vectors ${meta.stats.svgs}${meta.stats.rasters ? ` · masked groups ${meta.stats.rasters}` : ''}`);
  if (dir) {
    L.push(`\n## Files (written to disk)`);
    L.push(`- ${dir}`);
    L.push(`  - index.html — absolutely/flex positioned HTML reproduction (open in a browser)\n  - styles.css — one class per unique style + :hover/:active state rules\n  - tokens.css — CSS variables for the design tokens used\n  - assets/ — ${meta.stats.images} image file(s), ${meta.stats.svgs} SVG icon(s)\n  - preview.png — rendering of the frame for visual reference\n  - spec.json — full machine-readable tree (box, style, text runs, constraints, interactions)`);
  }
  if (meta.fonts.length) {
    L.push(`\n## Fonts — REQUIRED, not bundled`);
    L.push(`> ⚠ This design needs the fonts below. They are not included: add them to the project (self-host with @font-face, or a font service) or agree on substitutes.`);
    for (const ft of meta.fonts) L.push(`- **${ft.family}** — weights ${ft.weights.join(', ')}${ft.styles.length ? ` (${ft.styles.join(', ')})` : ''}${ft.installed ? '' : ' — not installed on this machine'}`);
  }
  if (meta.components.length) {
    L.push(`\n## Components used`);
    const byName = new Map();
    for (const c of meta.components) { if (!byName.has(c.name)) byName.set(c.name, { uses: 0, variants: new Set() }); const e = byName.get(c.name); e.uses += c.uses; if (c.variant) e.variants.add(fmtVariant(c.variant)); }
    for (const [name, e] of [...byName].sort((a, b) => b[1].uses - a[1].uses)) L.push(`- ${name} ×${e.uses}${e.variants.size ? ` — ${[...e.variants].slice(0, 4).join(' | ')}${e.variants.size > 4 ? ` | …+${e.variants.size - 4}` : ''}` : ''}`);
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
    for (const s of css) L.push(`- ${s.component} [${fmtVariant(s.from)}] \`${s.pseudo.join('`, `')}\` → [${fmtVariant(s.to)}]${s.source === 'variant-naming' ? ' (variant naming)' : ` (${timing(s)})`}: ${changeText(s)}`);
  }
  const jsStates = meta.states.filter(s => !s.pseudo && s.trigger !== 'AFTER_TIMEOUT');
  if (jsStates.length) {
    L.push(`\n## State changes that need JavaScript (click / toggle / key / drag)`);
    for (const s of jsStates) L.push(`- ${s.component} [${fmtVariant(s.via || s.from)}] on ${s.triggerText || s.trigger} → [${fmtVariant(s.to)}] (${timing(s)}): ${changeText(s)}`);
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
