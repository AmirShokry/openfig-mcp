// Spec tree -> HTML + deduplicated CSS classes.
import { slug } from './util.mjs';
import { AUTO_NAME } from './convert.mjs';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const decl = o => Object.entries(o || {}).filter(([k, v]) => v !== undefined && v !== null && !k.startsWith('/*')).map(([k, v]) => `${k}: ${v}`);
const inline = o => decl(o).join('; ');

/**
 * @returns {{ html: string, css: string, classCount: number }}
 */
export function toHtml(spec, { states = [], maxDepth = Infinity, collapsedNote = true } = {}) {
  const classes = new Map(); // css text -> class
  const used = new Set();
  const comments = new Map();
  // ---- which elements are buttons: they do something and look like one (not what they are called)
  // component variants with pointer states (:hover, :active, :focus…) from Figma interactions or variant naming
  const pointerVariants = new Set(states.filter(st => (st.pseudo || []).some(p => /^:(hover|active|focus)/.test(p))).map(st => `${st.component}|${attrSel(st.from)}`));
  const clickable = s => (s.interactions || []).some(i => /^ON_(CLICK|PRESS|MOUSE_DOWN|MOUSE_UP)$/.test(i.trigger) && i.action !== 'NONE');
  const pointer = s => !!s.component && pointerVariants.has(`${s.component.name}|${attrSel(s.component.variant)}`);
  /** Small, and holding only a short label and/or icons: no images, long text or other controls inside. */
  const buttonShaped = s => {
    const f = s._fig;
    if (!s.children?.length || (f && (f.h > 80 || f.w > 480))) return false;
    let texts = 0, ok = true;
    const walk = c => {
      for (const k of c.children || []) {
        if (k.image || (k.asset && k.assetKind !== 'svg')) ok = false;
        if (k.type === 'TEXT' && (++texts > 2 || (k.text || '').length > 40)) ok = false;
        if (clickable(k) || pointer(k)) ok = false;
        if (ok) walk(k);
      }
    };
    walk(s);
    return ok;
  };
  let inButton = false;
  const isButton = s => s.type !== 'TEXT' && !s.asset && buttonShaped(s) && (clickable(s) || pointer(s) || (!!s.component && /button|btn/i.test(s.component.name)));
  function classFor(spec) {
    const body = decl(spec.style).join('; ');
    if (!body) return null;
    if (classes.has(body)) return classes.get(body);
    const base = (spec.component && !AUTO_NAME.test(spec.component.name) ? spec.component.name : !AUTO_NAME.test(spec.name) && spec.type !== 'TEXT' ? spec.name : spec.type === 'TEXT' ? 'text' : spec.type.toLowerCase()).slice(0, 32);
    // a class can't start with a digit (browsers would drop the whole rule)
    const stem = /^\d/.test(slug(base) || 'el') ? `n-${slug(base)}` : (slug(base) || 'el');
    let name = stem, i = 2;
    while (used.has(name)) name = `${stem}-${i++}`;
    used.add(name); classes.set(body, name);
    const notes = Object.entries(spec.style || {}).filter(([k]) => k.startsWith('/*')).map(([k, v]) => `${k.slice(3, -3).trim()}: ${v}`);
    if (notes.length) comments.set(name, notes.join('; '));
    return name;
  }
  function attrs(s, cls) {
    const a = [];
    const c = [cls, s.textStyle?.className].filter(Boolean).join(' ');
    if (c) a.push(`class="${c}"`);
    a.push(`data-id="${s.id}"`);
    a.push(`data-name="${esc(s.name)}"`);
    if (s.component) {
      a.push(`data-component="${esc(s.component.name)}"`);
      if (s.component.variant) a.push(`data-variant="${esc(Object.entries(s.component.variant).map(([k, v]) => `${k}=${v}`).join(', '))}"`);
    }
    if (s.line) a.push(`data-stroke="${esc(s.line)}"`);
    if (s.interactions) {
      // compact hints, e.g. data-on-click="NAVIGATE Dashboard (1:23)"; the full list is in spec.json / DESIGN.md
      const byTrigger = new Map();
      for (const i of s.interactions) {
        if (i.action === 'SWAP_STATE' && (i.trigger === 'ON_HOVER' || i.trigger === 'ON_PRESS')) continue; // expressed as CSS
        if (i.action === 'NONE') continue; // no destination: nothing to wire up
        const k = `data-on-${(i.trigger === 'ON_KEY_DOWN' ? 'key' : i.trigger === 'AFTER_TIMEOUT' ? 'timeout' : i.trigger.replace(/^ON_/, '')).toLowerCase().replace(/_/g, '-')}`;
        const v = `${i.action}${i.target ? ` ${i.target.name} (${i.target.id})` : i.url ? ` ${i.url}` : i.variable ? ` ${i.variable}=${i.value}` : ''}${i.keys ? ` [${i.keys.join('+')}]` : ''}`;
        byTrigger.set(k, byTrigger.has(k) ? `${byTrigger.get(k)}; ${v}` : v);
      }
      for (const [k, v] of byTrigger) a.push(`${k}="${esc(v)}"`);
    }
    if (s.scroll) a.push(`data-scroll="${s.scroll}"`);
    for (const [col, mode] of Object.entries(s.modes || {})) a.push(`data-${col}="${esc(mode)}"`);
    const st = inline(s.box);
    if (st) a.push(`style="${esc(st)}"`);
    return a.join(' ');
  }
  function render(s, depth, indent) {
    const pad = '  '.repeat(indent);
    const cls = classFor(s);
    const at = attrs(s, cls);
    if (s.asset) return `${pad}<img src="${s.asset}" alt="${esc(s.component?.name || s.name)}" ${at}>`;
    if (s.image) return `${pad}<img src="${s.image.src}" alt="${esc(s.image.alt || s.name)}" ${at.replace(/style="/, `style="object-fit: ${s.image.fit}; `)}>`;
    if (s.type === 'TEXT') {
      // a run with a link becomes <a href> (Figma links part of a text: an email, "Terms", "Sign up")
      const run = r => {
        const st = inline(r.css), link = r.css?.['/* link */'];
        const style = st ? ` style="${esc(st)}"` : '';
        return link && !s.href ? `<a href="${esc(link)}"${style}>${esc(r.text)}</a>` : style ? `<span${style}>${esc(r.text)}</span>` : esc(r.text);
      };
      const content = s.runs ? s.runs.map(run).join('') : esc(s.text);
      const tag = s.href ? 'a' : 'p';
      const href = s.href ? ` href="${esc(s.href)}"` : '';
      const inner = s.style?.display === 'flex' ? `<span>${content}</span>` : content;
      return `${pad}<${tag}${href} ${at}>${inner}</${tag}>`;
    }
    // nothing inside a button is a button (a <button> can't contain another)
    const tag = !inButton && isButton(s) ? 'button' : 'div';
    if (!s.children?.length) return `${pad}<${tag} ${at}></${tag}>`;
    if (depth >= maxDepth) {
      const count = countNodes(s) - 1;
      return `${pad}<${tag} ${at}>${collapsedNote ? `<!-- ${count} nested nodes omitted: call get_frame with frame="${s.id}" -->` : ''}</${tag}>`;
    }
    const outer = inButton;
    if (tag === 'button') inButton = true;
    const inner = s.children.map(c => render(c, depth + 1, indent + 1)).join('\n');
    inButton = outer;
    return `${pad}<${tag} ${at}>\n${inner}\n${pad}</${tag}>`;
  }
  const html = render(spec, 0, 0);
  const css = [];
  css.push(`/* Reset so semantic tags don't add styles (zero specificity) */\n:where(button) { font: inherit; color: inherit; background: none; border: 0; padding: 0; text-align: inherit; cursor: pointer; }\n:where(p) { margin: 0; }\n:where(*) { box-sizing: border-box; }`);
  for (const [body, name] of classes) css.push(`.${name} { ${body}; }${comments.has(name) ? ` /* ${comments.get(name)} */` : ''}`);
  const stateCss = statesToCss(states);
  if (stateCss) css.push('\n/* ---- Interactive states (from Figma variant interactions) ---- */\n' + stateCss);
  return { html, css: css.join('\n'), classCount: classes.size };
}

export function countNodes(s) { return 1 + (s.children || []).reduce((a, c) => a + countNodes(c), 0); }

function attrSel(v) { return Object.entries(v || {}).map(([k, x]) => `${k}=${x}`).join(', '); }
/** Escape a value for use inside a double-quoted CSS attribute selector. */
const cssStr = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ');

export function statesToCss(states) {
  const out = [];
  for (const s of states) {
    if (!s.pseudo?.length) continue;
    const base = `[data-component="${cssStr(s.component)}"][data-variant="${cssStr(attrSel(s.from))}"]`;
    const label = `${s.component}: ${attrSel(s.from)} → ${attrSel(s.to)} (${s.source === 'variant-naming' ? 'from variant naming' : `Figma ${s.triggerText || s.trigger}`})`;
    out.push(`/* ${label.replace(/\*\//g, '* /')} */`);
    if (s.durationMs && s.transition && s.transition !== 'INSTANT_TRANSITION') out.push(`${base}, ${base} * { transition: all ${s.durationMs}ms ${s.easing || 'ease'}; } /* Figma: ${s.transition} */`);
    const sels = suffix => s.pseudo.map(p => `${base}${p}${suffix}`).join(', ');
    for (const [path, changes] of Object.entries(s.changes)) {
      const suffix = path === '(root)' ? '' : ' ' + path.split(' > ').map(p => `[data-name="${cssStr(p.replace(/\[\d+\]$/, ''))}"]`).join(' ');
      if (changes['/* asset */']) {
        // an icon/image changes: CSS can't recolor an <img>; swap the file or inline the SVG with currentColor
        out.push(`/*   ${(path || 'root').replace(/\*\//g, '* /')}: icon becomes ${changes['/* asset */']} (this export's file)${changes.color ? ` (color ${changes.color})` : ''} — inline the SVG with fill="currentColor" and set color, or swap the src */`);
        continue;
      }
      const decls = decl(changes).join('; ');
      if (decls) out.push(`${sels(suffix)} { ${decls}; }`);
    }
    if (s.shows) out.push(`/*   shows: ${s.shows.join(', ').replace(/\*\//g, '* /')} (only exists in the target variant: render it conditionally) */`);
    for (const h of s.hides || []) out.push(`${sels(' ' + h.split(' > ').map(p => `[data-name="${cssStr(p.replace(/\[\d+\]$/, ''))}"]`).join(' '))} { display: none; } /* hidden in target state */`);
  }
  return out.join('\n');
}
