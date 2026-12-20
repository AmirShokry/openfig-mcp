// Prototype interactions → structured, implementation-oriented descriptions:
// triggers, actions (navigate / overlays / scroll / URLs / variables / conditionals / media),
// what each interaction shows or hides, and CSS pseudo-class states derived from variants.
import { cssColor, gid, idOf, r2, slug, NULL_GUID } from './util.mjs';

// ------------------------------------------------------------------ vocab
const TRIGGER_TEXT = {
  ON_CLICK: 'click', ON_HOVER: 'while hovering', ON_PRESS: 'while pressing', MOUSE_ENTER: 'mouse enter', MOUSE_LEAVE: 'mouse leave',
  MOUSE_IN: 'mouse enter', MOUSE_OUT: 'mouse leave', MOUSE_DOWN: 'mouse down', MOUSE_UP: 'mouse up', AFTER_TIMEOUT: 'after delay',
  DRAG: 'drag', ON_KEY_DOWN: 'key press', ON_VOICE: 'voice command', ON_MEDIA_HIT: 'video reaches time', ON_MEDIA_END: 'video ends', NONE: 'none',
};
/** Triggers that map to CSS pseudo-classes. "While hovering/pressing" revert automatically = :hover/:active. */
export const TRIGGER_PSEUDO = { ON_HOVER: ':hover', MOUSE_ENTER: ':hover', MOUSE_IN: ':hover', ON_PRESS: ':active', MOUSE_DOWN: ':active' };
const KEYS = { 8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Control', 18: 'Alt', 27: 'Escape', 32: 'Space', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 46: 'Delete', 91: 'Meta', 93: 'Meta' };
const keyName = c => KEYS[c] || (c >= 65 && c <= 90 ? String.fromCharCode(c) : c >= 48 && c <= 57 ? String.fromCharCode(c) : c >= 112 && c <= 123 ? `F${c - 111}` : `key${c}`);
const TRANSITION_TEXT = t => (t || 'INSTANT_TRANSITION').replace('INSTANT_TRANSITION', 'instant').toLowerCase().replace(/_/g, ' ');
// a layer's override key: the same in the component and in every instance of it (as in convert.mjs)
const keyOf = raw => (raw.overrideKey && raw.overrideKey.sessionID !== NULL_GUID ? gid(raw.overrideKey) : idOf(raw));

// ------------------------------------------------------------------ variable / expression text
export function variableName(doc, vid) {
  const v = vid && doc.variable(vid.guid || vid.assetRef ? vid : { guid: vid });
  return v ? v.name : null;
}
export function describeData(doc, data, depth = 0) {
  if (!data || depth > 6) return '?';
  const v = data.value || {};
  if (v.alias) return variableName(doc, v.alias) || 'variable';
  if (v.expressionValue) {
    const { expressionFunction: fn, expressionArguments: args = [] } = v.expressionValue;
    const a = args.map(x => describeData(doc, x, depth + 1));
    const bin = { ADDITION: '+', SUBTRACTION: '-', MULTIPLY: '*', DIVIDE: '/', EQUALS: '==', NOT_EQUAL: '!=', LESS_THAN: '<', LESS_THAN_OR_EQUAL: '<=', GREATER_THAN: '>', GREATER_THAN_OR_EQUAL: '>=', AND: '&&', OR: '||' }[fn];
    if (bin && a.length === 2) return `(${a[0]} ${bin} ${a[1]})`;
    if (fn === 'NOT') return `!${a[0]}`;
    if (fn === 'NEGATE') return `-${a[0]}`;
    if (fn === 'TERNARY') return `(${a[0]} ? ${a[1]} : ${a[2]})`;
    return `${String(fn).toLowerCase()}(${a.join(', ')})`;
  }
  if (v.boolValue !== undefined) return String(v.boolValue);
  if (v.floatValue !== undefined) return String(r2(v.floatValue));
  if (v.textValue !== undefined) return JSON.stringify(v.textValue);
  if (v.colorValue) return cssColor(v.colorValue);
  return '?';
}

/** variable id → layers whose visibility is bound to it (the usual Figma show/hide pattern). */
export function visibilityBindings(doc) {
  if (doc._visBindings) return doc._visBindings;
  const map = new Map();
  for (const n of doc.nodes) {
    for (const e of n.variableConsumptionMap?.entries || []) {
      if (e.variableField !== 'VISIBLE') continue;
      const v = doc.variable(e.variableData?.value?.alias);
      if (!v) continue;
      const k = idOf(v);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push({ id: idOf(n), name: n.name, visibleByDefault: n.visible !== false });
    }
  }
  doc._visBindings = map;
  return map;
}

// ------------------------------------------------------------------ actions
function nodeRef(doc, guid) {
  if (!guid || guid.sessionID === NULL_GUID) return undefined;
  const t = doc.node(gid(guid));
  return t ? { id: idOf(t), name: t.name, type: t.type } : undefined;
}
const SPRINGS = { GENTLE_SPRING: [1, 100, 15], QUICK_SPRING: [1, 300, 20], BOUNCY_SPRING: [1, 600, 15], SLOW_SPRING: [1, 80, 20] };

/** A damped spring (mass, stiffness, damping) sampled into a CSS linear() easing. */
export function springEasing(mass, stiffness, damping, durationMs) {
  const w0 = Math.sqrt(stiffness / mass), zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const T = (durationMs || 1000) / 1000, N = 24, pts = [];
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * T;
    let x;
    if (zeta < 1) { const wd = w0 * Math.sqrt(1 - zeta * zeta); x = 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + (zeta * w0 / wd) * Math.sin(wd * t)); }
    else x = 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    pts.push(r2(i === N ? 1 : x));
  }
  return `linear(${pts.join(', ')})`;
}

function easing(a) {
  const t = a.easingType;
  if (SPRINGS[t] || t === 'CUSTOM_SPRING') {
    const [m, k, d] = t === 'CUSTOM_SPRING' && a.easingFunction?.length >= 3 ? a.easingFunction : SPRINGS[t];
    return springEasing(m, k, d, a.transitionDuration ? a.transitionDuration * 1000 : undefined);
  }
  if ((t === 'CUSTOM_CUBIC' || !t) && a.easingFunction?.length === 4 && a.easingFunction.every(v => Math.abs(v) <= 3)) return `cubic-bezier(${a.easingFunction.map(r2).join(', ')})`;
  if (!t) return undefined;
  return { LINEAR: 'linear', IN_CUBIC: 'cubic-bezier(0.32, 0, 0.67, 0)', OUT_CUBIC: 'cubic-bezier(0.33, 1, 0.68, 1)', INOUT_CUBIC: 'cubic-bezier(0.65, 0, 0.35, 1)', IN_BACK_CUBIC: 'cubic-bezier(0.36, 0, 0.66, -0.56)', OUT_BACK_CUBIC: 'cubic-bezier(0.34, 1.56, 0.64, 1)', INOUT_BACK_CUBIC: 'cubic-bezier(0.68, -0.6, 0.32, 1.6)' }[a.easingType] || a.easingType.toLowerCase().replace(/_/g, '-');
}

export function describeAction(doc, a) {
  const target = nodeRef(doc, a.transitionNodeID);
  const instant = !a.transitionType || a.transitionType === 'INSTANT_TRANSITION';
  const base = instant ? { transition: a.transitionType || undefined } : { transition: a.transitionType, durationMs: a.transitionDuration ? Math.round(a.transitionDuration * 1000) : undefined, easing: easing(a) };
  const anim = base.transition && base.transition !== 'INSTANT_TRANSITION' ? ` [${TRANSITION_TEXT(base.transition)}${base.durationMs ? ' ' + base.durationMs + 'ms' : ''}${base.easing ? ' ' + base.easing : ''}]` : '';
  const ct = a.connectionType, nt = a.navigationType;
  if (ct === 'URL') return { action: 'OPEN_URL', url: a.connectionURL, newTab: !!a.openUrlInNewTab, text: `opens ${a.connectionURL}${a.openUrlInNewTab ? ' in a new tab' : ''}` };
  if (ct === 'BACK') return { action: 'BACK', ...base, text: `goes back${anim}` };
  if (ct === 'CLOSE') return { action: 'CLOSE_OVERLAY', ...base, text: `closes the overlay${anim}` };
  if (ct === 'SET_VARIABLE') {
    const vid = a.targetVariable?.id || (a.targetVariableID ? { guid: a.targetVariableID } : null);
    const v = vid && doc.variable(vid);
    const value = a.targetVariableData ? describeData(doc, a.targetVariableData) : '?';
    const bound = v ? (visibilityBindings(doc).get(idOf(v)) || []) : [];
    return { action: 'SET_VARIABLE', variable: v?.name || '?', value, affectsVisibilityOf: bound.length ? bound : undefined,
      text: `sets ${v?.name || 'a variable'} = ${value}${bound.length ? ` → toggles visibility of ${bound.map(b => `"${b.name}" (${b.id}, ${b.visibleByDefault ? 'visible' : 'hidden'} by default)`).join(', ')}` : ''}` };
  }
  if (ct === 'SET_VARIABLE_MODE') {
    const set = doc.variableSet(a.targetVariableSetID) || null;
    const mode = set?.variableSetModes?.find(m => gid(m.id) === gid(a.targetVariableModeID));
    return { action: 'SET_VARIABLE_MODE', collection: set?.name, mode: mode?.name, text: `switches ${set?.name || 'a variable collection'} to mode "${mode?.name || '?'}" (e.g. theme / language)` };
  }
  if (ct === 'CONDITIONAL') {
    const branches = (a.conditionalActions || []).map(c => ({ condition: c.condition ? describeData(doc, c.condition) : 'else', actions: (c.actions || []).map(x => describeAction(doc, x)) }));
    return { action: 'CONDITIONAL', branches, text: branches.map((b, i) => `${b.condition === 'else' ? 'else' : `${i ? 'else if' : 'if'} ${b.condition}`}: ${b.actions.map(x => x.text).join('; ') || 'nothing'}`).join(' ') };
  }
  if (ct === 'UPDATE_MEDIA_RUNTIME') {
    return { action: 'MEDIA', media: a.mediaAction, target, text: `${String(a.mediaAction || 'controls').toLowerCase().replace(/_/g, ' ')} video${target ? ` "${target.name}"` : ''}${a.mediaSkipToTime ? ` at ${a.mediaSkipToTime}s` : ''}` };
  }
  if (ct === 'OBJECT_ANIMATION' || ct === 'UPDATE_ANIMATION_TIMELINE_STATE') return { action: 'ANIMATION', target, text: `plays an object animation${target ? ` on "${target.name}"` : ''}` };
  if (ct === 'NONE' && !nt) return { action: 'NONE', text: 'no action' };
  // INTERNAL_NODE
  if (nt === 'OVERLAY' || nt === 'SWAP') {
    const t = target ? doc.node(target.id) : null;
    const overlay = t ? {
      position: t.overlayPositionType || 'CENTER',
      offset: t.overlayPositionType === 'MANUAL' && a.overlayRelativePosition ? { x: r2(a.overlayRelativePosition.x), y: r2(a.overlayRelativePosition.y) } : undefined,
      closeOnOutsideClick: t.overlayBackgroundInteraction === 'CLOSE_ON_CLICK_OUTSIDE',
      backdrop: t.overlayBackgroundAppearance?.backgroundType === 'SOLID_COLOR' ? cssColor(t.overlayBackgroundAppearance.backgroundColor) : undefined,
    } : undefined;
    const what = nt === 'SWAP' ? 'replaces the current overlay with' : 'opens overlay/modal';
    return { action: nt === 'SWAP' ? 'SWAP_OVERLAY' : 'OVERLAY', target, overlay, ...base,
      text: `${what} "${target?.name}" (${target?.id})${overlay ? ` — position ${overlay.position.toLowerCase().replace(/_/g, ' ')}${overlay.closeOnOutsideClick ? ', closes on outside click' : ''}${overlay.backdrop ? `, backdrop ${overlay.backdrop}` : ''}` : ''}${anim}` };
  }
  if (nt === 'SCROLL_TO') return { action: 'SCROLL_TO', target, offset: a.extraScrollOffset ? { x: r2(a.extraScrollOffset.x), y: r2(a.extraScrollOffset.y) } : undefined, ...base, text: target ? `scrolls to "${target.name}" (${target.id})${anim}` : 'scrolls to a layer that is no longer in the file (the link has no target)' };
  // a link to another variant of the same component set is a variant change ("Change to"), not navigation
  const tnode = target ? doc.node(target.id) : null;
  const isVariant = tnode?.type === 'SYMBOL' && doc.componentSet(tnode);
  if (nt === 'SWAP_STATE' || isVariant) return { action: 'SWAP_STATE', target, ...base, text: `changes to variant "${target?.name}"${anim}` };
  if (!target) return { action: 'NONE', text: 'no destination (the link has no target in this file)' };
  return { action: 'NAVIGATE', target, preserveScroll: a.transitionPreserveScroll || undefined, ...base, text: `navigates to "${target.name}" (${target.id})${anim}` };
}

/** All interactions of a node, one entry per action (flat, backwards compatible). */
export function describeInteractions(doc, n) {
  const out = [];
  for (const it of n.prototypeInteractions || []) {
    if (it.isDeleted) continue;
    const ev = it.event || {};
    const trigger = ev.interactionType || 'ON_CLICK';
    const keys = ev.keyTrigger?.keyCodes?.length ? ev.keyTrigger.keyCodes.map(keyName) : undefined;
    const delayMs = ev.transitionTimeout ? Math.round(ev.transitionTimeout * 1000) : undefined;
    const triggerText = trigger === 'ON_KEY_DOWN' && keys ? `key ${keys.join('+')}` : trigger === 'AFTER_TIMEOUT' ? `after ${delayMs ?? 0}ms` : (TRIGGER_TEXT[trigger] || trigger.toLowerCase());
    for (const a of it.actions || []) {
      const d = describeAction(doc, a);
      out.push({ trigger, triggerText, keys, delayMs, whileActive: trigger === 'ON_HOVER' || trigger === 'ON_PRESS' || undefined, ...d, text: `${triggerText} → ${d.text}` });
    }
  }
  return out.length ? out : undefined;
}

// ------------------------------------------------------------------ variant-derived states
const STATE_PROP = /^(state|status|interaction|interaction state|states)$/i;
const DEFAULTISH = /^(default|normal|rest|resting|idle|enabled|none|base|static|off|false|no|placeholder)$/i;
const STATE_VALUE = [
  [/^(hover|hovered|hovering|mouse ?over)$/i, [':hover']],
  [/^(pressed|press|pressing|clicked|down|tap|tapped)$/i, [':active']],
  // "Active" / "Current" in nav, tabs, breadcrumbs means the current item, not the CSS :active (pressed) state
  [/^(active|current)$/i, ['[aria-current="page"]', '.is-active']],
  [/^(focus|focused|focussed|focus[- ]visible|keyboard focus)$/i, [':focus-visible']],
  [/^(disabled|inactive|unavailable)$/i, [':disabled', '[aria-disabled="true"]']],
  [/^(selected)$/i, ['[aria-selected="true"]']],
  [/^(checked)$/i, [':checked', '[aria-checked="true"]']],
  [/^(open|opened|expanded)$/i, ['[aria-expanded="true"]']],
  [/^(error|invalid|destructive)$/i, ['[aria-invalid="true"]']],
  [/^(loading|busy)$/i, ['[aria-busy="true"]']],
  [/^(visited)$/i, [':visited']],
];
const BOOL_PROP = [
  [/^(is ?)?(selected)$/i, ['[aria-selected="true"]']],
  [/^(is ?)?(checked|on|toggled|toggle)$/i, ['[aria-checked="true"]']],
  [/^(is ?)?(open|opened|expanded)$/i, ['[aria-expanded="true"]']],
  [/^(is ?)?(current|active)$/i, ['[aria-current="true"]']],
  [/^(is ?)?(disabled)$/i, [':disabled', '[aria-disabled="true"]']],
  [/^(has ?)?(error|invalid)$/i, ['[aria-invalid="true"]']],
];
const TRUEISH = /^(true|yes|on)$/i;

/** For a variant, the sibling variants that represent its interactive states (by Figma naming conventions). */
export function conventionStates(doc, sym) {
  const set = doc.componentSet(sym);
  const props = doc.variantProps(sym);
  if (!set || !props) return [];
  const siblings = doc.children(set).filter(c => c.type === 'SYMBOL');
  const out = [];
  for (const [key, val] of Object.entries(props)) {
    let rules = null;
    if (STATE_PROP.test(key.trim()) && DEFAULTISH.test(String(val).trim())) rules = STATE_VALUE;
    const boolRule = BOOL_PROP.find(([re]) => re.test(key.trim()));
    if (boolRule && !TRUEISH.test(String(val))) rules = 'bool';
    if (!rules) continue;
    for (const sib of siblings) {
      if (sib === sym) continue;
      const sp = doc.variantProps(sib) || {};
      if (Object.entries(props).some(([k, v]) => k !== key && sp[k] !== v)) continue; // differs only in this property
      const sv = String(sp[key] ?? '').trim();
      const pseudo = rules === 'bool' ? (TRUEISH.test(sv) ? boolRule[1] : null) : STATE_VALUE.find(([re]) => re.test(sv))?.[1];
      if (pseudo) out.push({ target: sib, pseudo, property: key, value: sv });
    }
  }
  return out;
}

export function flattenStyles(spec, path = '', out = {}) {
  if (!spec) return out;
  out[path] = { ...spec.style, ...(spec.text !== undefined ? { '/* text */': spec.text } : {}) };
  if (spec.asset) {
    // SVG/PNG assets: what changes is the image (and its color), not CSS on the <img>
    out[path] = { '/* asset */': spec.asset, ...(spec.iconColor ? { color: spec.iconColor } : {}) };
    return out;
  }
  const seen = {};
  for (const c of spec.children || []) { const k = c.name; seen[k] = (seen[k] || 0) + 1; flattenStyles(c, `${path}${path ? ' > ' : ''}${k}${seen[k] > 1 ? `[${seen[k]}]` : ''}`, out); }
  return out;
}

/**
 * Layer path (as flattenStyles names it) -> chain of override keys from the root, e.g. "/12:3/45:6".
 * `opaque` collects the chains of layers exported as one image, whose children aren't in the spec.
 */
export function layerChains(spec, path = '', chain = '', out = new Map(), opaque) {
  if (!spec) return out;
  out.set(path, chain);
  if (spec.asset) { opaque?.add(chain); return out; }
  const seen = {};
  for (const c of spec.children || []) {
    const k = c.name; seen[k] = (seen[k] || 0) + 1;
    layerChains(c, `${path}${path ? ' > ' : ''}${k}${seen[k] > 1 ? `[${seen[k]}]` : ''}`, `${chain}/${c._key ?? `#${k}`}`, out, opaque);
  }
  return out;
}

const RESET = { background: 'transparent', 'background-color': 'transparent', color: 'inherit', 'box-shadow': 'none', outline: 'none', 'outline-offset': '0', border: 'none', 'border-top': 'none', 'border-right': 'none', 'border-bottom': 'none', 'border-left': 'none', opacity: '1', filter: 'none', 'backdrop-filter': 'none', 'text-decoration': 'none', 'text-shadow': 'none', transform: 'none' };

function diffSpecs(a, b) {
  const changes = {}, shows = [], hides = [];
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const pa = a[p], pb = b[p];
    if (!pa) { shows.push(p); continue; }
    if (!pb) { hides.push(p); continue; }
    const d = {};
    const assetA = pa['/* asset */'], assetB = pb['/* asset */'];
    if (!!assetA !== !!assetB) continue; // drawn differently (image vs layers): no meaningful CSS diff
    for (const prop of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
      if (pa[prop] === pb[prop]) continue;
      if (pb[prop] !== undefined) { d[prop] = pb[prop]; continue; }
      // property removed in the target state: reset visual ones, ignore layout noise
      if (RESET[prop]) d[prop] = RESET[prop];
    }
    if (Object.keys(d).length) { if (assetB) { d['/* asset */'] = assetB; d['/* asset before */'] = assetA; } changes[p || '(root)'] = d; }
  }
  // only report top-most shown/hidden layers
  const top = list => list.filter(p => !list.some(q => q !== p && p.startsWith(q + ' > ')));
  return { changes, shows: top(shows), hides: top(hides) };
}

/**
 * Interactive states of every component variant used by a conversion:
 *  - prototype variant swaps (hover / press / click / timers…), following chains (Default→Hover→Pressed)
 *  - variant naming conventions (State=Hover/Focused/Disabled, Selected=True…) even without prototype links
 */
export function variantStates(doc, converter, ConverterClass) {
  const states = [];
  const seen = new Set();
  const specCache = new Map();
  const flat = sym => {
    if (!specCache.has(idOf(sym))) {
      const sub = new ConverterClass(doc, { tokens: converter.tokens, assets: converter.assets });
      const spec = sub.build(sym, null, sub.componentCtx(sym));
      specCache.set(idOf(sym), { styles: flattenStyles(spec), chains: layerChains(spec) });
    }
    return specCache.get(idOf(sym));
  };
  const usedChains = new Map();
  const chainsOf = key => {
    if (!usedChains.has(key)) usedChains.set(key, (converter.instanceSpecs?.get(key) || []).map(s => {
      const opaque = new Set();
      return { shown: new Set(layerChains(s, '', '', new Map(), opaque).values()), opaque };
    }));
    return usedChains.get(key);
  };
  const push = (root, info, from, to, extra) => {
    const k = `${idOf(root)}>${idOf(to)}>${extra.trigger}>${(extra.pseudo || []).join()}${extra.layer ? `>${idOf(from)}>${extra.layer.key}` : ''}`;
    if (seen.has(k)) return; seen.add(k);
    const base = flat(root);
    // back to the default variant (a menu closing): what changes is the way back from the state it was in
    let { changes, shows, hides } = to === root && from !== root ? diffSpecs(flat(from).styles, base.styles) : diffSpecs(base.styles, flat(to).styles);
    // leave out layers hidden in every instance in this frame (an icon switched off by a property).
    // Layers are matched by override key, not name: a swapped icon keeps its key but not its name.
    // A layer only counts as hidden where its parent is shown as layers; under a swapped parent or
    // inside an instance exported as one image it's unknown, so kept.
    const used = chainsOf(idOf(root));
    if (used.length) {
      const keep = p => {
        if (p === '(root)' || p === '') return true;
        const c = base.chains.get(p);
        if (c === undefined) return true;
        const parent = c.slice(0, c.lastIndexOf('/'));
        return !used.every(u => u.shown.has(parent) && !u.opaque.has(parent) && !u.shown.has(c));
      };
      changes = Object.fromEntries(Object.entries(changes).filter(([p]) => keep(p)));
      hides = hides.filter(keep);
    }
    states.push({
      component: info.name, componentId: info.setId || idOf(root),
      from: doc.variantProps(root) || { name: root.name }, via: from !== root ? (doc.variantProps(from) || { name: from.name }) : undefined,
      to: doc.variantProps(to) || { name: to.name }, toId: idOf(to), fromId: idOf(root), ...extra, changes, shows: shows.length ? shows : undefined, hides: hides.length ? hides : undefined,
    });
  };
  // Layers inside a variant that switch the whole component to another of its variants: a nav item that
  // opens its menu, a search button that turns the header into a search field, a list item that expands.
  // Figma keeps these on the nested layer, not on the variant.
  const nestedSwaps = v => {
    const out = [], set = doc.componentSet(v);
    if (!set) return out;
    const stack = [...doc.children(v)];
    while (stack.length) {
      const x = stack.pop();
      if (x.visible === false || x.phase === 'REMOVED') continue;
      for (const it of describeInteractions(doc, x) || []) {
        if (it.action !== 'SWAP_STATE' || !it.target) continue;
        const tgt = doc.node(it.target.id);
        if (tgt && tgt !== v && doc.componentSet(tgt) === set) out.push({ it, layer: x, tgt });
      }
      stack.push(...doc.children(x));
    }
    return out.reverse();
  };
  // the trigger layer's ids in this frame: the same layer (by override key) in each instance of the variant
  const layerIds = (root, layer) => {
    const key = keyOf(layer), ids = [];
    const find = s => { if (s._key === key && s !== undefined) { ids.push(s.id); return; } for (const c of s.children || []) find(c); };
    for (const s of converter.instanceSpecs?.get(idOf(root)) || []) for (const c of s.children || []) find(c);
    return ids;
  };
  for (const [symId, info] of converter.components) {
    const root = doc.node(symId);
    if (!root) continue;
    // 1) prototype swaps, BFS through pseudo-class chains
    const queue = [{ node: root, pseudo: '' }], visited = new Set([symId]);
    while (queue.length) {
      const { node, pseudo } = queue.shift();
      for (const it of describeInteractions(doc, node) || []) {
        if (it.action !== 'SWAP_STATE' || !it.target) continue;
        const tgt = doc.node(it.target.id);
        if (!tgt) continue;
        const ps = TRIGGER_PSEUDO[it.trigger];
        const chain = ps ? pseudo + ps : null;
        push(root, info, node, tgt, { trigger: it.trigger, triggerText: it.triggerText, source: 'prototype', pseudo: chain && !pseudo.includes(ps) ? [chain] : (ps && !pseudo ? [ps] : undefined), delayMs: it.delayMs, transition: it.transition, durationMs: it.durationMs, easing: it.easing });
        if (ps && !visited.has(it.target.id)) { visited.add(it.target.id); queue.push({ node: tgt, pseudo: chain }); }
      }
      // a nested layer's trigger: needs JavaScript (or :has()), followed through the states it opens
      for (const { it, layer, tgt } of nestedSwaps(node)) {
        // in the variant this frame uses, the trigger's ids are the frame's; in another state, the variant's own
        const ids = node === root ? layerIds(root, layer) : [];
        const where = ids.length ? ids.slice(0, 3).join(', ') + (ids.length > 3 ? ` …+${ids.length - 3}` : '') : idOf(layer);
        push(root, info, node, tgt, { trigger: it.trigger, triggerText: `${it.triggerText} on "${layer.name}" (${where})`, layer: { name: layer.name, key: keyOf(layer), id: idOf(layer), ids }, source: 'prototype', delayMs: it.delayMs, transition: it.transition, durationMs: it.durationMs, easing: it.easing });
        if (!visited.has(idOf(tgt))) { visited.add(idOf(tgt)); queue.push({ node: tgt, pseudo }); }
      }
    }
    // 2) naming conventions
    for (const c of conventionStates(doc, root)) {
      if (states.some(s => s.componentId === (info.setId || symId) && s.source === 'prototype' && s.pseudo?.join() === c.pseudo.join())) continue;
      push(root, info, root, c.target, { trigger: 'VARIANT', triggerText: `${c.property}=${c.value} variant`, source: 'variant-naming', pseudo: c.pseudo });
    }
  }
  return states;
}

/** Group AFTER_TIMEOUT swap chains into animation loops (carousels, marquees, loaders). */
export function animationLoops(states) {
  const timed = states.filter(s => s.trigger === 'AFTER_TIMEOUT');
  const byComp = new Map();
  for (const s of timed) { if (!byComp.has(s.componentId)) byComp.set(s.componentId, []); byComp.get(s.componentId).push(s); }
  return [...byComp.values()].map(list => ({
    component: list[0].component,
    steps: list.map(s => ({ from: s.via || s.from, to: s.to, afterMs: s.delayMs, transition: s.transition, durationMs: s.durationMs, easing: s.easing })),
  }));
}
