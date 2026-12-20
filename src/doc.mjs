// Loading + indexing a .fig file with openfig-core's parser.
import { Deck } from './deck.mjs';
import { statSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { gid, idOf, NULL_GUID } from './util.mjs';

// abs path -> { mtimeMs, doc }, least recently used first. A parsed file takes a lot of memory (100-400 MB
// measured on community files), so only the last few stay parsed; OPENFIG_MCP_MAX_FILES (or --max-files) changes it.
const cache = new Map();
const maxFiles = () => Math.max(1, Math.floor(+process.env.OPENFIG_MCP_MAX_FILES) || 4);
const trim = () => { while (cache.size > maxFiles()) cache.delete(cache.keys().next().value); };

/** Load (cached by path + mtime) and index a .fig file. */
export async function loadFig(path) {
  const abs = resolve(path);
  const st = statSync(abs);
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs) { cache.delete(abs); cache.set(abs, hit); trim(); return hit.doc; }
  const buf = readFileSync(abs);
  const deck = Deck.fromBytes(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const doc = new FigDoc(deck, abs);
  cache.delete(abs);
  cache.set(abs, { mtimeMs: st.mtimeMs, doc });
  trim();
  return doc;
}

export class FigDoc {
  constructor(deck, path) {
    this.deck = deck;
    this.path = path;
    this.nodes = deck.message.nodeChanges.filter(n => n.phase !== 'REMOVED');
    this.styles = this.nodes.filter(n => n.styleType);
    this.styleByKey = new Map(this.styles.filter(n => n.key).map(n => [n.key, n]));
    this.styleByGuid = new Map(this.styles.map(n => [idOf(n), n]));
    this.variables = this.nodes.filter(n => n.type === 'VARIABLE');
    this.variableSets = this.nodes.filter(n => n.type === 'VARIABLE_SET');
    this.varByGuid = new Map(this.variables.map(n => [idOf(n), n]));
    this.varByKey = new Map(this.variables.filter(n => n.key).map(n => [n.key, n]));
    this.varSetByGuid = new Map(this.variableSets.map(n => [idOf(n), n]));
    this.varSetByKey = new Map(this.variableSets.filter(n => n.key).map(n => [n.key, n]));
    this.symbolByKey = new Map(this.nodes.filter(n => n.type === 'SYMBOL' && n.componentKey).map(n => [n.componentKey, n]));
  }

  /**
   * A component property value (assignment or definition default) normalised to
   * { boolValue?, textValue?, guidValue? }. Figma stores it in `value` / `initialValue`, but often
   * only in `varValue.value` ({ boolValue | textDataValue | symbolIdValue | alias }).
   */
  propValue(x, modes) {
    if (!x) return null;
    const v = x.value || x.initialValue || {};
    const vv = x.varValue?.value || {};
    const out = {};
    const alias = vv.alias && this.resolveVariable(vv.alias, modes);
    const b = v.boolValue ?? vv.boolValue ?? alias?.boolValue;
    if (b !== undefined) out.boolValue = b;
    const t = v.textValue || vv.textDataValue || (typeof alias?.textValue === 'string' ? { characters: alias.textValue } : null) || x.legacyDerivedTextData;
    if (t) out.textValue = t;
    let g = v.guidValue || vv.symbolIdValue?.guid;
    if (!g && vv.symbolIdValue?.assetRef?.key) { const s = this.symbolByKey.get(vv.symbolIdValue.assetRef.key); if (s) g = s.guid; }
    if (g && g.sessionID !== NULL_GUID) out.guidValue = g;
    return Object.keys(out).length ? out : null;
  }
  get name() { return this.deck.deckMeta?.file_name || this.path.split(/[\\/]/).pop().replace(/\.fig$/i, ''); }
  get blobs() { return this.deck.message.blobs; }
  readImage(hash) { return this.deck.readImage(hash); }
  node(id) { const n = this.deck.getNode(id); return n && n.phase !== 'REMOVED' ? n : null; }
  parent(n) { return n?.parentIndex ? this.node(gid(n.parentIndex.guid)) : null; }
  children(n) {
    return this.deck.getChildren(idOf(n))
      .filter(c => c.phase !== 'REMOVED')
      .sort((a, b) => (a.parentIndex.position < b.parentIndex.position ? -1 : a.parentIndex.position > b.parentIndex.position ? 1 : 0));
  }
  pages() { return this.deck.getPages(); }
  pageOf(n) { let c = n; while (c && c.type !== 'CANVAS') c = this.parent(c); return c; }
  /** Ancestor chain (excluding DOCUMENT), root first. */
  ancestors(n) { const out = []; let c = n; while (c && c.type !== 'DOCUMENT') { out.unshift(c); c = this.parent(c); } return out; }
  isInternal(n) { const p = this.pageOf(n); return !p || p.internalOnly || p.name === 'Internal Only Canvas'; }

  styleRef(ref) {
    if (!ref) return null;
    if (ref.assetRef?.key) return this.styleByKey.get(ref.assetRef.key) || null;
    if (ref.guid && ref.guid.sessionID !== NULL_GUID) return this.styleByGuid.get(gid(ref.guid)) || null;
    return null;
  }
  /** Resolve a VariableID {guid|assetRef} to a VARIABLE node. */
  variable(vid) {
    if (!vid) return null;
    if (vid.guid && vid.guid.sessionID !== NULL_GUID) { const v = this.varByGuid.get(gid(vid.guid)); if (v) return v; }
    if (vid.assetRef?.key) return this.varByKey.get(vid.assetRef.key) || null;
    return null;
  }
  variableSet(sid) {
    if (!sid) return null;
    if (sid.guid) { const s = this.varSetByGuid.get(gid(sid.guid)); if (s) return s; }
    if (sid.assetRef?.key) return this.varSetByKey.get(sid.assetRef.key) || null;
    return null;
  }
  /**
   * Variable modes in effect below node `n`: the inherited map (set id -> mode id) plus the node's
   * own explicit modes (a frame set to "Dark", a component pinned to "Mobile", …).
   */
  modesFrom(n, inherited) {
    const entries = n?.variableModeBySetMap?.entries;
    if (!entries?.length) return inherited;
    const m = new Map(inherited || []);
    for (const e of entries) { const set = this.variableSet(e.variableSetID); if (set && e.variableModeID) m.set(idOf(set), gid(e.variableModeID)); }
    return m;
  }
  /** Default (first) mode of a variable collection. */
  defaultMode(set) {
    const modes = (set?.variableSetModes || []).slice().sort((a, b) => (a.sortPosition < b.sortPosition ? -1 : a.sortPosition > b.sortPosition ? 1 : 0));
    return modes[0] ? gid(modes[0].id) : null;
  }
  /** Resolve a variable (following aliases) to its raw value in the given modes, e.g. { colorValue }. */
  resolveVariable(vid, modes, depth = 0) {
    const v = this.variable(vid);
    if (!v || depth > 16) return null;
    const set = this.variableSet(v.variableSetID);
    const entries = v.variableDataValues?.entries || [];
    const want = set && modes?.get(idOf(set));
    const def = set && this.defaultMode(set);
    const e = (want && entries.find(x => gid(x.modeID) === want)) || (def && entries.find(x => gid(x.modeID) === def)) || entries[0];
    const val = e?.variableData?.value;
    if (!val) return null;
    return val.alias ? this.resolveVariable(val.alias, modes, depth + 1) : val;
  }

  /**
   * A SOLID paint's color and alpha (0–1, paint opacity included), resolved through its bound variable
   * in the given modes. Figma copies a bound variable's alpha into the paint's opacity (stored color
   * a=1, opacity = the variable's alpha in the default mode), so that opacity isn't applied again.
   */
  paintColor(p, modes) {
    const po = p.opacity ?? 1;
    const alias = p.colorVar?.value?.alias;
    const v = alias && this.resolveVariable(alias, modes)?.colorValue;
    if (!v) { const c = p.color || {}; return { ...c, a: (c.a ?? 1) * po }; }
    const def = this.resolveVariable(alias, new Map())?.colorValue;
    const mirrored = Math.abs(po - (def?.a ?? 1)) < 0.01;
    return { ...v, a: (v.a ?? 1) * (mirrored ? 1 : po) };
  }

  /** If a component lives in a variant set, return the set. */
  componentSet(sym) { const p = this.parent(sym); return p?.isStateGroup ? p : null; }
  variantProps(sym) {
    const set = this.componentSet(sym);
    if (!set) return null;
    const defs = new Map((set.componentPropDefs || []).map(p => [gid(p.id), p.name]));
    const props = Object.fromEntries((sym.variantPropSpecs || []).map(v => [defs.get(gid(v.propDefId)) || '?', v.value]));
    if (!Object.keys(props).length) { // fall back to parsing the "A=b, C=d" name
      for (const part of String(sym.name).split(',')) { const [k, v] = part.split('='); if (v !== undefined) props[k.trim()] = v.trim(); }
    }
    return props;
  }
  componentName(sym) { const set = this.componentSet(sym); return set ? set.name : sym.name; }
}
