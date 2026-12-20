import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdtempSync, rmSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { FigFile, FigDoc, Converter, TokenRegistry, toHtml } from '../src/index.mjs';
import { parseNodeRef, normalizeRef, cssColor, fontWeight } from '../src/util.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fx = n => join(here, 'fixtures', n);
const samplesDir = resolve(here, '..', '..', 'samples');
const SAMPLE = process.env.FIG_SAMPLE || (existsSync(samplesDir) ? readdirSync(samplesDir).filter(f => f.endsWith('.fig')).map(f => join(samplesDir, f))[0] : null);

test('parseNodeRef handles ids, dashed ids and Figma URLs', () => {
  assert.equal(parseNodeRef('1:234'), '1:234');
  assert.equal(parseNodeRef('1-234'), '1:234');
  assert.equal(parseNodeRef('https://www.figma.com/proto/abc/x?node-id=4-15930&p=f'), '4:15930');
  assert.equal(parseNodeRef('https://www.figma.com/design/abc/x?node-id=13%3A37'), '13:37');
  assert.equal(parseNodeRef('Login screen'), null);
  // a layer inside an instance, as Figma's "Copy link to selection" writes it
  assert.equal(normalizeRef('https://www.figma.com/design/abc/x?node-id=I11-11510%3B7758-12316&t=k'), 'I11:11510;7758:12316');
  assert.equal(normalizeRef('I11-11510;7758-12316'), 'I11:11510;7758:12316');
  assert.equal(normalizeRef('MacBook Pro 14" - 4'), 'MacBook Pro 14" - 4');
});

test('color and weight helpers', () => {
  assert.equal(cssColor({ r: 1, g: 0, b: 0, a: 1 }), '#ff0000');
  assert.equal(cssColor({ r: 0, g: 0, b: 0, a: 1 }, 0.5), 'rgba(0, 0, 0, 0.5)');
  assert.equal(fontWeight('Semi Bold'), 600);
  assert.equal(fontWeight('ExtraBold Italic'), 800);
  assert.equal(fontWeight('Black'), 900);
});

test('basic shapes fixture: frames, svg assets, html', async () => {
  const f = await FigFile.open(fx('basic-shapes.fig'));
  const frames = f.listFrames();
  assert.equal(frames[0].name, 'basic_shapes');
  const out = mkdtempSync(join(tmpdir(), 'ofm-'));
  try {
    const r = await f.getFrame('basic_shapes', { outDir: out });
    assert.ok(r.meta.stats.svgs >= 4, 'vectors exported as svg');
    for (const file of readdirSync(join(out, 'assets'))) assert.match(readFileSync(join(out, 'assets', file), 'utf8'), /<path|<rect|<ellipse|<line/, `${file} has geometry`);
    assert.match(r.fullHtml, /<img src="assets\/.*\.svg"/);
    assert.ok(existsSync(join(out, 'preview.png')));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('clip content maps to overflow hidden only when clipping is on', async () => {
  const f = await FigFile.open(fx('clip-test.fig'));
  const on = (await f.getFrame('clip_on', { write: false })).spec;
  const off = (await f.getFrame('clip_off', { write: false })).spec;
  assert.equal(on.style.overflow, 'hidden');
  assert.equal(off.style.overflow, undefined);
});

/** Inject a Figma Variables collection (Light/Dark) into a loaded file — the shape follows the kiwi schema. */
function withVariables(doc) {
  const g = (l) => ({ sessionID: 900, localID: l });
  const set = { guid: g(1), phase: 'CREATED', type: 'VARIABLE_SET', name: 'Theme', parentIndex: { guid: { sessionID: 0, localID: 2 }, position: 'a' },
    variableSetModes: [{ id: g(10), name: 'Light', sortPosition: 'a' }, { id: g(11), name: 'Dark', sortPosition: 'b' }] };
  const bg = { guid: g(2), phase: 'CREATED', type: 'VARIABLE', name: 'color/bg', variableSetID: { guid: g(1) }, variableResolvedType: 'COLOR', parentIndex: { guid: g(1), position: 'a' },
    variableDataValues: { entries: [
      { modeID: g(10), variableData: { value: { colorValue: { r: 1, g: 1, b: 1, a: 1 } }, dataType: 'COLOR', resolvedDataType: 'COLOR' } },
      { modeID: g(11), variableData: { value: { colorValue: { r: 0, g: 0, b: 0, a: 1 } }, dataType: 'COLOR', resolvedDataType: 'COLOR' } }] } };
  const surface = { guid: g(3), phase: 'CREATED', type: 'VARIABLE', name: 'color/surface', variableSetID: { guid: g(1) }, variableResolvedType: 'COLOR', parentIndex: { guid: g(1), position: 'b' },
    variableDataValues: { entries: [
      { modeID: g(10), variableData: { value: { alias: { guid: g(2) } }, dataType: 'ALIAS' } },
      { modeID: g(11), variableData: { value: { colorValue: { r: 0.2, g: 0.2, b: 0.2, a: 1 } }, dataType: 'COLOR' } }] } };
  const radius = { guid: g(4), phase: 'CREATED', type: 'VARIABLE', name: 'radius/md', variableSetID: { guid: g(1) }, variableResolvedType: 'FLOAT', parentIndex: { guid: g(1), position: 'c' },
    variableDataValues: { entries: [{ modeID: g(10), variableData: { value: { floatValue: 8 }, dataType: 'FLOAT' } }, { modeID: g(11), variableData: { value: { floatValue: 8 }, dataType: 'FLOAT' } }] } };
  for (const n of [set, bg, surface, radius]) { doc.deck.message.nodeChanges.push(n); doc.deck.nodeMap.set(`900:${n.guid.localID}`, n); }
  return new FigDoc(doc.deck, doc.path);
}

test('Figma variables: modes become CSS custom properties, paints and radii reference them', async () => {
  const f = await FigFile.open(fx('clip-test.fig'));
  const doc = withVariables(f.doc);
  const reg = new TokenRegistry(doc);
  const css = reg.toCss();
  assert.match(css, /--theme-color-bg: #ffffff;/);
  assert.match(css, /--theme-color-surface: var\(--theme-color-bg\);/);
  assert.match(css, /--theme-radius-md: 8px;/);
  assert.match(css, /\[data-theme="dark"\] \{[\s\S]*--theme-color-bg: #000000;[\s\S]*--theme-color-surface: #333333;/);
  // a node whose fill and corner radius are bound to variables
  const conv = new Converter(doc);
  const frame = doc.node('1:2');
  const bound = { ...frame, cornerRadius: 8,
    fillPaints: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true, colorVar: { value: { alias: { guid: { sessionID: 900, localID: 3 } } }, dataType: 'ALIAS' } }],
    variableConsumptionMap: { entries: [{ variableField: 'CORNER_RADIUS', variableData: { value: { alias: { guid: { sessionID: 900, localID: 4 } } }, dataType: 'ALIAS' } }] } };
  const style = conv.styleCss(bound);
  assert.equal(style.background, 'var(--theme-color-surface)');
  assert.equal(style['border-radius'], 'var(--theme-radius-md)');
  assert.ok(conv.tokens.usedVars.has('--theme-color-surface'));
});

test('per-side stroke weights: bound variables win over stored copies; no stored side means the uniform weight (never outline: 0px)', async () => {
  const f = await FigFile.open(fx('clip-test.fig'));
  const doc = withVariables(f.doc);
  const conv = new Converter(doc);
  const frame = doc.node('1:2');
  const stroke = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }];
  const bind = field => ({ variableField: field, variableData: { value: { alias: { guid: { sessionID: 900, localID: 4 } } }, dataType: 'ALIAS' } }); // radius/md = 8
  const base = { ...frame, strokePaints: stroke, strokeWeight: 1, strokeAlign: 'INSIDE', borderStrokeWeightsIndependent: true };
  // every side bound to the variable, the stored copies 0 (what the table showed): 8px, like Figma and the preview
  const allBound = conv.styleCss({ ...base, borderTopWeight: 0, borderRightWeight: 0, borderBottomWeight: 0, borderLeftWeight: 0,
    variableConsumptionMap: { entries: ['BORDER_TOP_WEIGHT', 'BORDER_RIGHT_WEIGHT', 'BORDER_BOTTOM_WEIGHT', 'BORDER_LEFT_WEIGHT'].map(bind) } });
  assert.equal(allBound.outline, '8px solid #000000');
  // independent, but no side stored: the uniform weight
  assert.equal(conv.styleCss(base).outline, '1px solid #000000');
  // only the top bound (8), the rest stored as 0: a top-only stroke
  const top = conv.styleCss({ ...base, borderTopWeight: 0, borderRightWeight: 0, borderBottomWeight: 0, borderLeftWeight: 0, variableConsumptionMap: { entries: [bind('BORDER_TOP_WEIGHT')] } });
  assert.equal(top.outline, undefined);
  assert.match(top['box-shadow'], /inset 0 8px 0 0 #000000/);
  // every side stored as 0 but Figma stored the stroke's outline (it draws it): the uniform weight
  const zeros = { ...base, borderTopWeight: 0, borderRightWeight: 0, borderBottomWeight: 0, borderLeftWeight: 0 };
  assert.equal(conv.styleCss({ ...zeros, strokeGeometry: [{ commandsBlob: 0 }] }).outline, '1px solid #000000');
  // all sides really 0 and nothing drawn: no stroke at all
  const none = conv.styleCss({ ...zeros, strokeGeometry: [] });
  assert.equal(none.outline, undefined);
  assert.equal(none['box-shadow'], undefined);
});

test('linear gradient angle and stops follow the paint transform', () => {
  const conv = new Converter({ styleRef: () => null, doc: null });
  // identity transform = left→right gradient
  const css = conv.paint({ type: 'GRADIENT_LINEAR', opacity: 1, stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 }], transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 } }, 200, 100);
  assert.equal(css, 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)');
  // rotated 90° = top→bottom
  const down = conv.paint({ type: 'GRADIENT_LINEAR', opacity: 1, stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 }], transform: { m00: 0, m01: 1, m02: 0, m10: -1, m11: 0, m12: 1 } }, 100, 100);
  assert.equal(down, 'linear-gradient(180deg, #ff0000 0%, #0000ff 100%)');
});

test('a gradient stretch that changes colour and alpha is sampled as Figma blends it (unpremultiplied)', () => {
  const conv = new Converter({ styleRef: () => null, doc: null });
  const I = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const css = conv.paint({ type: 'GRADIENT_LINEAR', opacity: 1, stops: [{ color: { r: 0.2, g: 0.2, b: 0.2, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 0, a: 0 }, position: 1 }], transform: I }, 200, 10);
  // CSS alone would keep #333 all the way to transparent; Figma darkens the colour as it fades
  assert.match(css, /rgba\(26, 26, 26, 0\.5\) 50%/);
  assert.equal(css.match(/%/g).length, 9);
  // only the alpha changes: CSS blends that the same way, so no extra stops
  const fade = conv.paint({ type: 'GRADIENT_LINEAR', opacity: 1, stops: [{ color: { r: 0, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 0, a: 0 }, position: 1 }], transform: I }, 200, 10);
  assert.equal(fade, 'linear-gradient(90deg, #000000 0%, rgba(0, 0, 0, 0) 100%)');
});

const balanced = s => { let d = 0; for (const ch of s) { if (ch === '(') d++; else if (ch === ')') d--; if (d < 0) return false; } return d === 0; };

test('generated CSS is well-formed for every screen of the sample file', { skip: !SAMPLE && 'no sample .fig' }, async () => {
  const f = await FigFile.open(SAMPLE);
  const screens = f.listFrames().filter(x => x.kind === 'screen');
  assert.ok(screens.length > 0);
  for (const s of screens) {
    const r = await f.getFrame(s.id, { write: false });
    for (const line of r.fullCss.split('\n')) {
      const body = line.replace(/\/\*.*?\*\//g, '');
      assert.ok(balanced(body), `unbalanced parens in ${s.id}: ${line.slice(0, 160)}`);
      assert.equal((body.match(/\{/g) || []).length, (body.match(/\}/g) || []).length, `unbalanced braces in ${s.id}: ${line.slice(0, 160)}`);
      assert.ok(!/undefined|NaN/.test(body), `bad value in ${s.id}: ${line.slice(0, 160)}`);
    }
    assert.ok(!/style="[^"]*(undefined|NaN)/.test(r.fullHtml), `bad inline style in ${s.id}`);
  }
});

test('instance overrides: hidden layers stay hidden and ids are Figma instance paths', { skip: !SAMPLE && 'no sample .fig' }, async () => {
  const f = await FigFile.open(SAMPLE);
  let checked = 0;
  for (const screen of f.listFrames().filter(x => x.kind === 'screen')) {
    const r = await f.getFrame(screen.id, { write: false });
    if (!r.meta.stats.instances) continue;
    const ids = []; const walk = s => { ids.push(s.id); (s.children || []).forEach(walk); }; walk(r.spec);
    assert.equal(new Set(ids).size, ids.length, `node ids are unique in ${screen.id}`);
    assert.ok(ids.some(i => /^I\d+:\d+;/.test(i)), 'instance children use I<instance>;<child> ids');
    if (++checked >= 3) break;
  }
  assert.ok(checked > 0, 'found screens with instances');
});

// ---------------------------------------------------------------- interactions (synthetic, schema-shaped)
import { describeInteractions, conventionStates } from '../src/interactions.mjs';

function addNodes(doc, nodes) {
  for (const n of nodes) {
    doc.deck.message.nodeChanges.push(n);
    const id = `${n.guid.sessionID}:${n.guid.localID}`;
    doc.deck.nodeMap.set(id, n);
    const pid = `${n.parentIndex.guid.sessionID}:${n.parentIndex.guid.localID}`;
    if (!doc.deck.childrenMap.has(pid)) doc.deck.childrenMap.set(pid, []);
    doc.deck.childrenMap.get(pid).push(n);
  }
  return new FigDoc(doc.deck, doc.path);
}
const G = l => ({ sessionID: 901, localID: l });
const page = { sessionID: 0, localID: 1 };

test('interactions: overlays, keys, URLs, scroll-to, back/close, conditionals, variables → show/hide', async () => {
  const f = await FigFile.open(fx('clip-test.fig'));
  let doc = withVariables(f.doc); // Theme collection: color/bg, color/surface, radius/md
  const g = (l) => ({ sessionID: 900, localID: l });
  // a boolean variable bound to a menu's visibility
  doc = addNodes(doc, [
    { guid: g(5), phase: 'CREATED', type: 'VARIABLE', name: 'menuOpen', variableSetID: { guid: g(1) }, variableResolvedType: 'BOOLEAN', parentIndex: { guid: g(1), position: 'd' },
      variableDataValues: { entries: [{ modeID: g(10), variableData: { value: { boolValue: false }, dataType: 'BOOLEAN' } }] } },
    { guid: G(1), phase: 'CREATED', type: 'FRAME', name: 'Modal', size: { x: 400, y: 300 }, parentIndex: { guid: page, position: 'x' },
      overlayPositionType: 'CENTER', overlayBackgroundInteraction: 'CLOSE_ON_CLICK_OUTSIDE', overlayBackgroundAppearance: { backgroundType: 'SOLID_COLOR', backgroundColor: { r: 0, g: 0, b: 0, a: 0.5 } } },
    { guid: G(2), phase: 'CREATED', type: 'FRAME', name: 'Dropdown menu', visible: false, size: { x: 200, y: 100 }, parentIndex: { guid: page, position: 'y' },
      variableConsumptionMap: { entries: [{ variableField: 'VISIBLE', variableData: { value: { alias: { guid: g(5) } }, dataType: 'ALIAS' } }] } },
    { guid: G(3), phase: 'CREATED', type: 'FRAME', name: 'Pricing', size: { x: 100, y: 100 }, parentIndex: { guid: page, position: 'z' } },
  ]);
  const alias = id => ({ value: { alias: { guid: id } }, dataType: 'ALIAS' });
  const node = { name: 'Button', prototypeInteractions: [
    { event: { interactionType: 'ON_CLICK' }, actions: [{ connectionType: 'INTERNAL_NODE', navigationType: 'OVERLAY', transitionNodeID: G(1), transitionType: 'DISSOLVE', transitionDuration: 0.3, easingType: 'OUT_CUBIC' }] },
    { event: { interactionType: 'ON_KEY_DOWN', keyTrigger: { keyCodes: [27] } }, actions: [{ connectionType: 'CLOSE' }] },
    { event: { interactionType: 'MOUSE_ENTER' }, actions: [{ connectionType: 'SET_VARIABLE', targetVariable: { id: { guid: g(5) } }, targetVariableData: { value: { boolValue: true }, dataType: 'BOOLEAN' } }] },
    { event: { interactionType: 'ON_CLICK' }, actions: [{ connectionType: 'SET_VARIABLE', targetVariable: { id: { guid: g(5) } },
      targetVariableData: { value: { expressionValue: { expressionFunction: 'NOT', expressionArguments: [alias(g(5))] } }, dataType: 'EXPRESSION' } }] },
    { event: { interactionType: 'ON_CLICK' }, actions: [{ connectionType: 'CONDITIONAL', conditionalActions: [
      { condition: alias(g(5)), actions: [{ connectionType: 'INTERNAL_NODE', navigationType: 'SCROLL_TO', transitionNodeID: G(3) }] },
      { actions: [{ connectionType: 'URL', connectionURL: 'https://example.com', openUrlInNewTab: true }] }] }] },
    { event: { interactionType: 'ON_CLICK' }, actions: [{ connectionType: 'BACK' }] },
    { event: { interactionType: 'ON_CLICK' }, actions: [{ connectionType: 'SET_VARIABLE_MODE', targetVariableSetID: { guid: g(1) }, targetVariableModeID: g(11) }] },
  ] };
  const ix = describeInteractions(doc, node);
  const t = ix.map(i => i.text);
  assert.match(t[0], /^click → opens overlay\/modal "Modal" \(901:1\) — position center, closes on outside click, backdrop rgba\(0, 0, 0, 0.5\) \[dissolve 300ms/);
  assert.equal(t[1], 'key Escape → closes the overlay');
  assert.match(t[2], /^mouse enter → sets menuOpen = true → toggles visibility of "Dropdown menu" \(901:2, hidden by default\)/);
  assert.match(t[3], /sets menuOpen = !menuOpen/);
  assert.match(t[4], /^click → if menuOpen: scrolls to "Pricing" \(901:3\) else: opens https:\/\/example.com in a new tab$/);
  assert.equal(t[5], 'click → goes back');
  assert.equal(t[6], 'click → switches Theme to mode "Dark" (e.g. theme / language)');
  assert.deepEqual(ix[1].keys, ['Escape']);
  assert.equal(ix[0].overlay.closeOnOutsideClick, true);
});

test('pseudo-class states from variant naming: hover, focus, disabled, selected', async () => {
  const f = await FigFile.open(fx('clip-test.fig'));
  const set = { guid: G(20), phase: 'CREATED', type: 'FRAME', isStateGroup: true, name: 'Button', parentIndex: { guid: page, position: 'q' } };
  const v = (l, name) => ({ guid: G(l), phase: 'CREATED', type: 'SYMBOL', name, size: { x: 100, y: 40 }, parentIndex: { guid: G(20), position: String(l) } });
  const doc = addNodes(f.doc, [set, v(21, 'State=Default, Selected=False'), v(22, 'State=Hover, Selected=False'), v(23, 'State=Focused, Selected=False'),
    v(24, 'State=Disabled, Selected=False'), v(25, 'State=Default, Selected=True'), v(26, 'State=Hover, Selected=True')]);
  const states = conventionStates(doc, doc.node('901:21'));
  const map = Object.fromEntries(states.map(s => [s.target.name, s.pseudo.join(' ')]));
  assert.equal(map['State=Hover, Selected=False'], ':hover');
  assert.equal(map['State=Focused, Selected=False'], ':focus-visible');
  assert.equal(map['State=Disabled, Selected=False'], ':disabled [aria-disabled="true"]');
  assert.equal(map['State=Default, Selected=True'], '[aria-selected="true"]');
  assert.equal(map['State=Hover, Selected=True'], undefined, 'only variants differing in one property');
});

test('fonts: project fonts folder, @font-face, and an ask-the-user warning for missing ones', async () => {
  const { locateFonts, fontReport, fontWarning, fontFaceCss } = await import('../src/fonts.mjs');
  const { copyFileSync, mkdirSync: mk, readdirSync: rd } = await import('fs');
  // any installed TrueType font stands in for a design font placed in <fig folder>/fonts
  const sysDirs = [process.env.WINDIR && join(process.env.WINDIR, 'Fonts'), '/usr/share/fonts', '/System/Library/Fonts', '/Library/Fonts'].filter(Boolean);
  const findTtf = d => { try { for (const e of rd(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isFile() && /\.ttf$/i.test(e.name)) return p; if (e.isDirectory()) { const r = findTtf(p); if (r) return r; } } } catch {} return null; };
  const ttf = sysDirs.map(findTtf).find(Boolean);
  const proj = mkdtempSync(join(tmpdir(), 'openfig-fonts-'));
  try {
    const fig = join(proj, 'design.fig');
    const missing = [{ family: 'No Such Font 123', style: 'Semi Bold' }];
    const rep = fontReport(missing, { figPath: fig });
    assert.equal(rep[0].installed, false);
    assert.deepEqual(rep[0].missing, ['Semi Bold']);
    const warn = fontWarning(rep, { figPath: fig });
    assert.match(warn, /^Missing fonts \(continue/);
    assert.match(warn, /falls back to sans-serif/);
    assert.match(warn, /No Such Font 123: Semi Bold/);
    assert.ok(warn.includes(join(proj, 'fonts')));
    if (ttf) {
      mk(join(proj, 'fonts'));
      copyFileSync(ttf, join(proj, 'fonts', 'Design.ttf'));
      const faces = locateFonts([{ family: 'x' }], { figPath: fig }); // unknown family -> not found
      assert.equal(faces[0].file, null);
      const { css, copies } = fontFaceCss([{ family: 'My Font', style: 'Bold', weight: 700, italic: false, file: join(proj, 'fonts', 'Design.ttf'), source: 'project' }]);
      assert.match(css, /@font-face \{ font-family: 'My Font'; src: url\('assets\/fonts\/Design\.ttf'\) format\('truetype'\); font-weight: 700; font-style: normal;/);
      assert.equal(copies.size, 1);
    }
  } finally { rmSync(proj, { recursive: true, force: true }); }
});

test('verify style check: library defaults that differ from Figma are listed, matching styles are not', async () => {
  const { styleDiff } = await import('../src/verify.mjs');
  const figma = { opacity: 1, border: 1, shadow: true, radius: [8, 8, 8, 8], background: { r: 255, g: 255, b: 255, a: 1 } };
  const page = { radius: [8, 8, 8, 8], background: 'rgb(255, 255, 255)', backgroundImage: false, border: 0, insetShadow: true, shadow: true, opacity: 1 };
  assert.deepEqual(styleDiff(figma, page), []);
  // a library dialog: square paper, its own elevation removed, a different surface color
  const lib = { ...page, radius: [0, 0, 0, 0], background: 'rgb(250, 250, 250)', shadow: false };
  const props = styleDiff(figma, lib).map(d => d[0]);
  assert.deepEqual(props.sort(), ['background', 'border-radius', 'shadow']);
  // text: size, weight, line height, color
  const t = { text: true, opacity: 1, border: 0, shadow: false, color: { r: 0, g: 0, b: 0, a: 1 }, fontSize: 16, fontWeight: 600, lineHeight: 24, letterSpacing: 0 };
  const pt = { opacity: 1, shadow: false, textStroke: 0, color: 'rgba(0, 0, 0, 0.87)', fontSize: 14, fontWeight: 400, lineHeight: 20, letterSpacing: 0.15 };
  assert.deepEqual(styleDiff(t, pt).map(d => d[0]).sort(), ['color', 'font-size', 'font-weight', 'letter-spacing', 'line-height'].sort());
  // images carry their own shape and paint
  assert.deepEqual(styleDiff(figma, { ...lib, media: true }), []);
});

test('verify steps: click, hover, fill and press reach the state to compare; a step that finds nothing fails clearly', { skip: !(await import('../src/verify.mjs')).findBrowser() && 'no Chrome/Edge' }, async () => {
  const { runSteps, findBrowser } = await import('../src/verify.mjs');
  const { chromium } = await import('playwright-core');
  const dir = mkdtempSync(join(tmpdir(), 'openfig-steps-'));
  const page = join(dir, 'p.html');
  (await import('fs')).writeFileSync(page, `<!doctype html><body>
    <button id="star" aria-pressed="false" onclick="this.setAttribute('aria-pressed', this.getAttribute('aria-pressed') === 'true' ? 'false' : 'true')">☆ Star</button>
    <div id="tip" onmouseenter="document.body.dataset.hovered = 'yes'">Hover me</div>
    <input id="q" onkeydown="if (event.key === 'Enter') document.body.dataset.searched = this.value">
  </body>`);
  const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
  try {
    const p = await browser.newPage();
    await p.goto((await import('url')).pathToFileURL(page).href);
    const done = await runSteps(p, [
      { action: 'click', selector: '#star' },
      { action: 'hover', text: 'Hover me' },
      { action: 'fill', selector: '#q', value: 'shoes' },
      { action: 'press', selector: '#q', key: 'Enter' },
      { action: 'wait', ms: 10 },
    ]);
    assert.deepEqual(done, ['click "#star"', 'hover text "Hover me"', 'fill "#q" = "shoes"', 'press "#q" Enter', 'wait 10ms']);
    assert.equal(await p.getAttribute('#star', 'aria-pressed'), 'true');
    assert.equal(await p.evaluate(() => document.body.dataset.hovered), 'yes');
    assert.equal(await p.evaluate(() => document.body.dataset.searched), 'shoes');
    await assert.rejects(runSteps(p, [{ action: 'click', selector: '#star' }, { action: 'click', selector: '#nope' }]), /^Error: step 2 \(click "#nope"\) failed: /);
    await assert.rejects(runSteps(p, [{ action: 'click' }]), /step 1 \(click\): give a selector or text/);
  } finally { await browser.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('small controls stay boxes around their icons; plain icons stay one image', () => {
  const conv = new Converter({ styleRef: () => null, doc: null, resolveVariable: () => null });
  const fill = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }];
  const vector = { type: 'VECTOR', size: { x: 12, y: 12 } };
  const box = (over = {}) => ({ type: 'FRAME', size: { x: 32, y: 32 }, ...over });
  // its own fill (a round arrow button), stroke or shadow
  assert.equal(conv.isControl(box({ fillPaints: fill }), [vector]), true);
  assert.equal(conv.isControl(box({ strokePaints: fill, strokeWeight: 1 }), [vector]), true);
  assert.equal(conv.isControl(box({ effects: [{ type: 'DROP_SHADOW', visible: true }] }), [vector]), true);
  // auto layout with two things (a row of icons); one thing is just a wrapper
  assert.equal(conv.isControl(box({ stackMode: 'HORIZONTAL' }), [vector, vector]), true);
  assert.equal(conv.isControl(box({ stackMode: 'HORIZONTAL' }), [vector]), false);
  // a filled circle covering a group, with a logo on top (social button)
  const circle = { type: 'ELLIPSE', size: { x: 32, y: 32 }, fillPaints: fill };
  assert.equal(conv.isControl({ type: 'GROUP', size: { x: 32, y: 32 } }, [circle, vector]), true);
  // the same drawing inside a component (an "info" icon) stays one icon
  assert.equal(conv.isControl({ type: 'SYMBOL', size: { x: 32, y: 32 } }, [circle, vector]), false);
  // invisible / transparent paint doesn't count; plain vectors are an icon
  assert.equal(conv.isControl(box({ fillPaints: [{ ...fill[0], visible: false }, { ...fill[0], color: { r: 0, g: 0, b: 0, a: 0 } }] }), [vector]), false);
  assert.equal(conv.isControl(box(), [vector, vector]), false);
});

test('buttons: elements that do something and look like one, whatever they are called', () => {
  const at = (s, w, h) => Object.defineProperty(s, '_fig', { value: { x: 0, y: 0, w, h }, enumerable: false });
  const text = (t) => at({ id: `t${t.length}`, name: t, type: 'TEXT', text: t, box: {}, style: {} }, 60, 20);
  const icon = at({ id: 'i', name: 'heart', type: 'FRAME', asset: 'assets/heart.svg', assetKind: 'svg', box: {}, style: {} }, 20, 20);
  const node = (name, kids, extra = {}, size = [120, 40]) => at({ id: name, name, type: 'INSTANCE', box: {}, style: {}, children: kids, ...extra }, ...size);
  const tags = html => [...html.matchAll(/<(button|div) [^>]*data-name="([^"]+)"/g)].map(m => `${m[1]}:${m[2]}`);
  const click = [{ trigger: 'ON_CLICK', action: 'NAVIGATE', target: { id: '9:9', name: 'Next' } }];
  // a "Like" toggle: no "button" in its name, but clicking it does something
  assert.deepEqual(tags(toHtml(node('Like', [icon], { component: { name: 'Like' }, interactions: click })).html), ['button:Like']);
  // a hover state (from Figma interactions or variant naming) makes a small labelled component a button
  const states = [{ component: 'Chip', from: { State: 'Default' }, to: { State: 'Hover' }, pseudo: [':hover'], changes: {} }];
  assert.deepEqual(tags(toHtml(node('Chip', [text('Filter')], { component: { name: 'Chip', variant: { State: 'Default' } } }), { states }).html), ['button:Chip']);
  // the name alone still counts for a button-shaped component
  assert.deepEqual(tags(toHtml(node('Primary', [text('Save')], { component: { name: 'Primary Button' } })).html), ['button:Primary']);
  // a "CTA banner" (large, with an image and a paragraph) is not a button, even if clickable
  const image = at({ id: 'img', name: 'photo', type: 'RECTANGLE', image: { src: 'a.png', fit: 'cover' }, box: {}, style: {} }, 400, 300);
  const banner = node('CTA banner', [image, text('Summer sale: everything you need for the beach, now 50% off')], { component: { name: 'CTA banner' }, interactions: click }, [1200, 400]);
  assert.deepEqual(tags(toHtml(banner).html), ['div:CTA banner']);
  // a card holding a clickable control is not itself the button: the control is
  const card = node('Card', [text('Shoes'), node('Buy', [text('Buy')], { interactions: click }, [80, 32])], { interactions: click }, [300, 70]);
  assert.deepEqual(tags(toHtml(card).html), ['div:Card', 'button:Buy']);
  // nothing inside a button becomes a button (a <button> can't contain another)
  const base = node('_Button base', [text('Go')], { component: { name: '_Button base' } });
  assert.deepEqual(tags(toHtml(node('Button', [base], { component: { name: 'Button' }, interactions: click })).html), ['button:Button', 'div:_Button base']);
  // plain names without behaviour stay divs
  assert.deepEqual(tags(toHtml(node('Frame 14', [text('Shop Now')])).html), ['div:Frame 14']);
});

test('only the last few parsed files stay in memory (OPENFIG_MCP_MAX_FILES)', async () => {
  const { loadFig } = await import('../src/doc.mjs');
  const before = process.env.OPENFIG_MCP_MAX_FILES;
  process.env.OPENFIG_MCP_MAX_FILES = '1';
  try {
    const a = await loadFig(fx('basic-shapes.fig'));
    assert.equal(await loadFig(fx('basic-shapes.fig')), a, 'reused while it is the latest');
    await loadFig(fx('clip-test.fig'));
    assert.notEqual(await loadFig(fx('basic-shapes.fig')), a, 'evicted by the next file, parsed again');
  } finally {
    if (before === undefined) delete process.env.OPENFIG_MCP_MAX_FILES; else process.env.OPENFIG_MCP_MAX_FILES = before;
  }
});

test('an id the file does not have explains what to do instead of opening the link', async () => {
  const f = await FigFile.open(fx('basic-shapes.fig'));
  assert.throws(() => f.findNode('https://www.figma.com/design/AbC123/My-Shop-App?node-id=99999-1'), e =>
    /No node with id 99999:1/.test(e.message) && /"My Shop App"/.test(e.message) && /pass that name instead/.test(e.message) && /Save local copy/.test(e.message) && /Don't open the link/.test(e.message));
});

const INTERACTIVE = resolve(here, '..', '..', 'samples', '8 Interactive UI Designs (Community).fig');
test('instances report what they change compared with their component', { skip: !existsSync(INTERACTIVE) && 'sample file not present' }, async () => {
  const f = await FigFile.open(INTERACTIVE);
  const r = await f.getFrame('1:33529', { write: false, render: false, maxChars: 1e7 });
  // the icon is black in the component, grey in every use on this screen
  assert.match(r.summary, /- dots-horizontal ×6 \(1:26691\)\n  changed per use: Icon: stroke 6\/6/);
  assert.match(r.summary, /Avatar: hidden 7\/7/);
  const find = (n, id) => n.id === id ? n : (n.children || []).reduce((x, c) => x || find(c, id), null);
  assert.deepEqual(find(r.spec, '1:33924').component.changes, ['Icon: stroke → #a6a6a6']);
  assert.ok(find(r.spec, '1:33925').component.changes.includes('Avatar ×6: hidden'));
});
