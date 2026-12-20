// Design tokens: Figma styles (fill/text/effect/grid) and Figma Variables (collections + modes).
import { cssColor, gid, idOf, r2, slug, fontWeight } from './util.mjs';
import { genericFamily } from './fonts.mjs';

const STYLE_PREFIX = { FILL: 'color', TEXT: 'text', EFFECT: 'shadow', GRID: 'grid' };

export function styleTokenName(st) { return `--${STYLE_PREFIX[st.styleType] || slug(st.styleType)}-${slug(st.name)}`; }
export function textStyleClass(st) { return `ts-${slug(st.name)}`; }

export function variableTokenName(doc, v) {
  const set = doc.variableSet(v.variableSetID);
  const base = slug(v.name.replace(/\//g, '-'));
  return `--${set ? slug(set.name) + '-' : ''}${base}`;
}

/** Plain-value CSS for a text style / text node font properties (no color). */
export function typographyCss(n) {
  const f = n.fontName || {};
  const css = { 'font-family': `'${f.family}', ${genericFamily(f.family)}`, 'font-weight': fontWeight(f.style) };
  if (/italic/i.test(f.style || '')) css['font-style'] = 'italic';
  if (n.fontSize) css['font-size'] = `${r2(n.fontSize)}px`;
  const lh = n.lineHeight;
  if (lh) {
    if (lh.units === 'PIXELS') css['line-height'] = `${r2(lh.value)}px`;
    else if (lh.units === 'PERCENT') {
      // Figma lays out a relative line height rounded to whole pixels (16px at 140% -> 22px, not 22.4)
      if (lh.value !== 100) css['line-height'] = n.fontSize ? `${Math.round(n.fontSize * lh.value / 100)}px` : r2(lh.value / 100);
      else {
        // Figma "Auto" = the font's own line height, which Figma records per font in derivedTextData
        const meta = (n.derivedTextData?.fontMetaData || []).find(m => m.key?.family === f.family && (m.key?.style === f.style || !f.style)) || n.derivedTextData?.fontMetaData?.[0];
        css['line-height'] = meta?.fontLineHeight ? r2(meta.fontLineHeight) : 'normal';
      }
    }
    else if (lh.units === 'RAW') css['line-height'] = n.fontSize ? `${Math.round(n.fontSize * lh.value)}px` : r2(lh.value);
  }
  // Figma "vertical trim" (cap height to baseline) -> CSS text-box trimming
  if (n.leadingTrim === 'CAP_HEIGHT') css['text-box'] = 'trim-both cap alphabetic';
  const ls = n.letterSpacing;
  // a percentage is a fraction of the font size: 10.5% is 0.105em (two decimals, 0.11em, would add up to 0.3px
  // per letter on a 64px heading)
  if (ls?.value) css['letter-spacing'] = ls.units === 'PERCENT' ? `${+(ls.value / 100).toFixed(4)}em` : `${r2(ls.value)}px`;
  if (n.textCase && n.textCase !== 'ORIGINAL') css['text-transform'] = { UPPER: 'uppercase', LOWER: 'lowercase', TITLE: 'capitalize' }[n.textCase] || undefined;
  if (n.textDecoration && n.textDecoration !== 'NONE') {
    css['text-decoration'] = n.textDecoration === 'STRIKETHROUGH' ? 'line-through' : 'underline';
    const len = v => (typeof v === 'number' ? `${r2(v)}px` : v?.units === 'PERCENT' ? `${r2(v.value)}%` : v?.value !== undefined && v?.units !== 'AUTO' ? `${r2(v.value)}px` : null);
    const off = len(n.textUnderlineOffset), th = len(n.textDecorationThickness);
    if (off && n.textDecoration === 'UNDERLINE') css['text-underline-offset'] = off;
    if (th) css['text-decoration-thickness'] = th;
  }
  return css;
}

function variableValueCss(doc, data, resolvedType, seen = new Set()) {
  const val = data?.value;
  if (!val) return null;
  if (val.alias) {
    const target = doc.variable(val.alias);
    if (!target || seen.has(idOf(target))) return null;
    return `var(${variableTokenName(doc, target)})`;
  }
  const t = resolvedType || data.resolvedDataType || data.dataType;
  if (val.colorValue) return cssColor(val.colorValue);
  if (val.floatValue !== undefined) return t === 'FLOAT' || t === 'NUMBER' ? `${r2(val.floatValue)}` : `${r2(val.floatValue)}`;
  if (val.textValue !== undefined) return JSON.stringify(val.textValue);
  if (val.boolValue !== undefined) return String(val.boolValue);
  return null;
}

/**
 * Tracks which tokens a conversion touched, and emits tokens.css / JSON.
 */
export class TokenRegistry {
  constructor(doc) { this.doc = doc; this.used = new Map(); this.usedVars = new Map(); }

  styleVar(st) { const name = styleTokenName(st); this.used.set(name, st); return name; }
  textClass(st) { this.used.set(styleTokenName(st), st); return textStyleClass(st); }
  variableVar(v) { const name = variableTokenName(this.doc, v); this.usedVars.set(name, v); return name; }

  /** VariableData that aliases a variable -> `var(--x)` or null. */
  aliasVar(data) {
    const alias = data?.value?.alias;
    if (!alias) return null;
    const v = this.doc.variable(alias);
    if (!v) return null;
    return `var(${this.variableVar(v)})`;
  }

  /** Every token in the file (or only the used ones). */
  collect({ onlyUsed = false } = {}) {
    const doc = this.doc;
    const styles = onlyUsed ? [...this.used.values()] : doc.styles.filter(s => !doc.isInternal(s) || true);
    const uniq = new Map();
    for (const st of styles) uniq.set(styleTokenName(st), st);
    const colors = [], typography = [], shadows = [], other = [];
    for (const [name, st] of uniq) {
      if (st.styleType === 'FILL') {
        const paints = (st.fillPaints || []).filter(p => p.visible !== false);
        const value = paints.length === 1 && paints[0].type === 'SOLID' ? cssColor(paints[0].color, paints[0].opacity ?? 1) : paints.map(p => p.type === 'SOLID' ? cssColor(p.color, p.opacity ?? 1) : `/* ${p.type} */`).join(', ');
        colors.push({ name, figmaName: st.name, value, description: st.styleDescription || undefined });
      } else if (st.styleType === 'TEXT') {
        typography.push({ name, className: textStyleClass(st), figmaName: st.name, value: typographyCss(st) });
      } else if (st.styleType === 'EFFECT') {
        shadows.push({ name, figmaName: st.name, value: effectsCss(st.effects || [])['box-shadow'] || null, effects: st.effects?.map(e => e.type) });
      } else other.push({ name, figmaName: st.name, type: st.styleType });
    }
    // Variables
    let vars = onlyUsed ? [...this.usedVars.values()] : doc.variables;
    // include every variable an alias points to (in any mode), so no var() is left undefined
    const seen = new Set(vars.map(idOf)), queue = [...vars];
    while (queue.length) {
      const v = queue.pop();
      for (const e of v.variableDataValues?.entries || []) {
        const t = e.variableData?.value?.alias && doc.variable(e.variableData.value.alias);
        if (t && !seen.has(idOf(t))) { seen.add(idOf(t)); vars.push(t); queue.push(t); }
      }
    }
    // a library variable can exist several times (local copies with the same name): keep one
    const byName = new Map();
    for (const v of vars) { const k = variableTokenName(doc, v); if (!byName.has(k)) byName.set(k, v); }
    vars = [...byName.values()];
    const collections = new Map();
    for (const v of vars) {
      const set = doc.variableSet(v.variableSetID);
      const key = set ? idOf(set) : '(none)';
      if (!collections.has(key)) {
        const modes = (set?.variableSetModes || []).slice().sort((a, b) => (a.sortPosition < b.sortPosition ? -1 : 1));
        collections.set(key, { name: set?.name || '(no collection)', modes: modes.map(m => ({ id: gid(m.id), name: m.name })), variables: [] });
      }
      const col = collections.get(key);
      const values = {};
      for (const e of v.variableDataValues?.entries || []) {
        const mode = col.modes.find(m => m.id === gid(e.modeID));
        values[mode?.name || gid(e.modeID)] = variableValueCss(doc, e.variableData, v.variableResolvedType);
      }
      col.variables.push({ name: variableTokenName(doc, v), figmaName: v.name, type: v.variableResolvedType, values, scopes: v.variableScopes || undefined, codeSyntax: v.variableTokenName || undefined });
    }
    return { colors, typography, shadows, other, variables: [...collections.values()] };
  }

  /** CSS custom properties + typography utility classes (+ one block per extra variable mode). */
  toCss(opts) {
    const t = this.collect(opts);
    const lines = [':root {'];
    for (const c of t.colors) lines.push(`  ${c.name}: ${c.value}; /* ${c.figmaName} */`);
    for (const s of t.shadows) if (s.value) lines.push(`  ${s.name}: ${s.value}; /* ${s.figmaName} */`);
    const extraModes = [];
    for (const col of t.variables) {
      const def = col.modes[0]?.name;
      for (const v of col.variables) {
        const val = v.values[def] ?? Object.values(v.values)[0];
        if (val != null) lines.push(`  ${v.name}: ${v.type === 'FLOAT' && /^-?[\d.]+$/.test(val) && !/opacity|weight|z-?index|ratio/i.test(v.figmaName) ? val + 'px' : val}; /* ${col.name} / ${v.figmaName} */`);
      }
      // every mode gets a block when there are several, so a layer pinned to the default mode works too
      if (col.modes.length > 1) for (const m of col.modes) extraModes.push({ col, mode: m });
    }
    lines.push('}');
    for (const { col, mode } of extraModes) {
      lines.push(`\n/* ${col.name} — mode "${mode.name}" */\n[data-${slug(col.name) || 'mode'}="${slug(mode.name)}"] {`);
      for (const v of col.variables) { const val = v.values[mode.name]; if (val != null) lines.push(`  ${v.name}: ${v.type === 'FLOAT' && /^-?[\d.]+$/.test(val) && !/opacity|weight|z-?index|ratio/i.test(v.figmaName) ? val + 'px' : val};`); }
      lines.push('}');
    }
    for (const ty of t.typography) {
      lines.push(`\n/* Text style: ${ty.figmaName} */\n.${ty.className} { ${Object.entries(ty.value).map(([k, v]) => `${k}: ${v}`).join('; ')}; }`);
    }
    return lines.join('\n') + '\n';
  }
}

/** Figma effects -> CSS (box-shadow / filter / backdrop-filter). */
export function effectsCss(effects, reg) {
  const shadows = [], css = {};
  for (const e of effects || []) {
    if (e.visible === false) continue;
    if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
      const col = (reg && e.colorVar && reg.aliasVar(e.colorVar)) || cssColor(e.color);
      shadows.push(`${e.type === 'INNER_SHADOW' ? 'inset ' : ''}${r2(e.offset?.x || 0)}px ${r2(e.offset?.y || 0)}px ${r2(e.radius || 0)}px ${r2(e.spread || 0)}px ${col}`);
    } else if (e.type === 'FOREGROUND_BLUR') css.filter = `blur(${r2((e.radius || 0) / 2)}px)`;
    else if (e.type === 'BACKGROUND_BLUR') css['backdrop-filter'] = `blur(${r2((e.radius || 0) / 2)}px)`;
    else css[`/* effect */`] = `${e.type} (not expressible in CSS)`;
  }
  // Figma draws later effects on top; CSS draws the first shadow on top
  if (shadows.length) css['box-shadow'] = shadows.reverse().join(', ');
  return css;
}
