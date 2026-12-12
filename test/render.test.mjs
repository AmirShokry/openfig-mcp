// Rendering and component-resolution tests against Figma's "Simple Design System" community file
// (variables, modes, component properties, nested instance swaps). The file is not committed:
// CI downloads it (see .github/workflows/ci.yml); locally set SDS_FIG or put it in ../fixtures-extra.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync, readdirSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { PNG } from 'pngjs';
import ssimPkg from 'ssim.js';
import { FigFile } from '../src/index.mjs';
import { renderSvg, svgToPng } from '../src/render.mjs';
import { springEasing, describeAction } from '../src/interactions.mjs';

const ssim = ssimPkg.ssim || ssimPkg.default?.ssim || ssimPkg;
const here = dirname(fileURLToPath(import.meta.url));
const SDS = process.env.SDS_FIG || resolve(here, '..', '..', 'fixtures-extra', '1380235722331273046-figma-simple-design-system.fig');
const skip = existsSync(SDS) ? false : 'Simple Design System .fig not available (set SDS_FIG)';

let fig;
const open = async () => (fig ||= await FigFile.open(SDS));
const decode = buf => PNG.sync.read(buf);

test('cover renders like Figma\'s own thumbnail (glyph outlines, no fonts needed)', { skip }, async () => {
  const f = await open();
  const cover = f.doc.children(f.doc.pages()[0]).find(n => n.type === 'FRAME' && Math.abs(n.transform?.m02 || 0) < 1 && Math.abs(n.transform?.m12 || 0) < 1);
  const r = await renderSvg(f.doc, cover);
  assert.equal(r.stats.textFallback, 0);
  assert.ok(r.stats.glyphs > 10);
  assert.doesNotMatch(r.svg, /<text|NaN/);
  // meta.json: the thumbnail is Figma's render of this 1920x1080 frame at 400x225
  assert.ok(f.doc.deck.thumbnail, 'thumbnail.png in the .fig');
  const thumb = decode(Buffer.from(f.doc.deck.thumbnail));
  const ours = decode(await svgToPng(r.svg, { maxDim: thumb.width }));
  assert.equal(ours.width, thumb.width);
  const h = Math.min(ours.height, thumb.height);
  const crop = img => ({ data: img.data.subarray(0, img.width * h * 4), width: img.width, height: h });
  const { mssim } = ssim(crop(ours), crop(thumb));
  assert.ok(mssim > 0.9, `SSIM vs Figma thumbnail ${mssim}`);
});

test('component properties: text, instance swap and boolean values are applied', { skip }, async () => {
  const f = await open();
  const out = mkdtempSync(join(tmpdir(), 'openfig-sds-'));
  try {
    const r = await f.getFrame('227:18235', { outDir: out, maxChars: 200000 });
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    for (const label of ['Would you like to upgrade?', 'View planned updates', 'Update to version 3.0']) assert.ok(html.includes(label), label);
    assert.doesNotMatch(html, />Button</, 'default "Button" labels must be replaced by the property values');
    // the close button's icon is swapped to "X" (default is a star)
    assert.match(html, /src="assets\/x\.svg"[^>]*data-name="X"|data-name="X"[^>]*src="assets\/x\.svg"|alt="X"/);
    // a checkbox is a box (its own fill and border, styleable per state) around its check mark, not one image
    assert.doesNotMatch(html, /src="assets\/checkbox[^"]*\.svg"/);
    assert.ok((html.match(/src="assets\/check\.svg"/g) || []).length >= 9, 'the check marks are SVGs inside the checkboxes');
    // identical icons share one file
    assert.equal(readdirSync(join(out, 'assets')).filter(n => /^check(-\d+)?\.svg$/.test(n)).length, 2); // default + disabled state
    // every var() used is defined, nothing defined twice in :root
    const tokens = readFileSync(join(out, 'tokens.css'), 'utf8'), css = readFileSync(join(out, 'styles.css'), 'utf8');
    const defined = new Set([...tokens.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map(m => m[1]));
    const undef = [...new Set([...(css + tokens + html).matchAll(/var\((--[\w-]+)/g)].map(m => m[1]))].filter(v => !defined.has(v));
    assert.deepEqual(undef, []);
    const root = tokens.split(/\n\}/)[0];
    const rootDefs = [...root.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map(m => m[1]);
    assert.equal(new Set(rootDefs).size, rootDefs.length);
    assert.doesNotMatch(css + html, /NaN|border-radius: \d{5,}px/);
    // hover rules are real changes; instant transitions have no fake duration/easing
    assert.match(css, /\[data-component="Button"\]\[data-variant="Variant=Primary, State=Default, Size=Medium"\]:hover \{ background: var\(--color-background-brand-hover\); \}/);
    assert.doesNotMatch(r.summary, /instant \d+ms|cubic-bezier\(1, 300/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('nested override bound to a variable renders in the variable\'s color (checkbox check is white)', { skip }, async () => {
  const f = await open();
  const sym = f.doc.nodes.find(n => n.type === 'SYMBOL' && n.name === 'State=Default, Value Type=Checked' && f.doc.componentSet(n)?.name === 'Checkbox Field');
  const r = await renderSvg(f.doc, sym);
  assert.match(r.svg, /fill="#f5f5f5"/); // check mark: Text/Brand/On Brand
  assert.match(r.svg, /fill="#2c2c2c"/); // box
});

test('swapped variant takes the new variant\'s fills (Neutral button is light, not Primary dark)', { skip }, async () => {
  const f = await open();
  const r = await renderSvg(f.doc, f.findNode('522:11573'));
  assert.equal(r.stats.textFallback, 0);
  // the card's "Read this article" button: Button Group swaps it to Variant=Neutral (#e3e3e3), the
  // instance layer still carries the Primary variant's dark fill
  const card = r.svg.slice(r.svg.lastIndexOf('data-name="Button Group"'));
  assert.match(card.slice(0, 400), /fill="#e3e3e3"/);
});

test('layers fully outside the visible area are skipped (no resvg crash)', { skip }, async () => {
  const f = await open();
  const r = await renderSvg(f.doc, f.findNode('227:18235'));
  assert.ok(r.stats.culled > 0);
  const png = await svgToPng(r.svg, { maxDim: 800 });
  assert.ok(png.length > 1000);
});

test('every frame of the file renders without errors or font fallback', { skip, timeout: 300000 }, async () => {
  const f = await open();
  let fallback = 0, n = 0;
  for (const fr of f.listFrames({ includeComponents: true }).slice(0, 150)) {
    const r = await renderSvg(f.doc, f.findNode(fr.id));
    fallback += r.stats.textFallback; n++;
    const attrs = r.svg.replace(/data:[^"]+/g, ''); // base64 images can contain any letters
    assert.doesNotMatch(attrs, /\bNaN\b|\bundefined\b/, fr.id);
  }
  assert.equal(fallback, 0);
  assert.ok(n > 50);
});

test('interactions: no-destination links, variant targets, springs', async () => {
  const doc = { node: () => null, variable: () => null, variableSet: () => null, componentSet: () => null };
  assert.equal(describeAction(doc, { connectionType: 'INTERNAL_NODE', navigationType: 'NAVIGATE' }).action, 'NONE');
  assert.doesNotMatch(describeAction(doc, { connectionType: 'INTERNAL_NODE' }).text, /undefined/);
  const variant = { guid: { sessionID: 1, localID: 2 }, name: 'State=Hover', type: 'SYMBOL' };
  const doc2 = { ...doc, node: id => (id === '1:2' ? variant : null), componentSet: n => (n === variant ? { name: 'Link' } : null) };
  const a = describeAction(doc2, { connectionType: 'INTERNAL_NODE', navigationType: 'NAVIGATE', transitionNodeID: { sessionID: 1, localID: 2 } });
  assert.equal(a.action, 'SWAP_STATE');
  const spring = describeAction(doc, { connectionType: 'BACK', transitionType: 'SMART_ANIMATE', transitionDuration: 0.6, easingType: 'QUICK_SPRING', easingFunction: [1, 300, 20, 0] });
  assert.match(spring.easing, /^linear\(0, /);
  assert.match(springEasing(1, 300, 20, 600), /, 1\)$/);
  const instant = describeAction(doc, { connectionType: 'BACK', transitionType: 'INSTANT_TRANSITION', transitionDuration: 0.744, easingFunction: [1, 300, 20, 0] });
  assert.equal(instant.durationMs, undefined);
  assert.equal(instant.easing, undefined);
});

test('property values stored only in varValue (value: {}) are read', async () => {
  const { FigDoc } = await import('../src/doc.mjs');
  const doc = Object.create(FigDoc.prototype);
  doc.symbolByKey = new Map([['abc', { guid: { sessionID: 13, localID: 27700 } }]]);
  doc.variable = () => null;
  // shapes from openfig-causes.md: Icon Button swap, label text, boolean toggle
  assert.deepEqual(doc.propValue({ defID: { sessionID: 4527, localID: 5 }, value: {}, varValue: { value: { symbolIdValue: { guid: { sessionID: 13, localID: 27700 } } } } }), { guidValue: { sessionID: 13, localID: 27700 } });
  assert.deepEqual(doc.propValue({ value: {}, varValue: { value: { textDataValue: { characters: 'Select module' } } } }), { textValue: { characters: 'Select module' } });
  assert.deepEqual(doc.propValue({ value: {}, varValue: { value: { boolValue: false } } }), { boolValue: false });
  assert.deepEqual(doc.propValue({ value: {}, varValue: { value: { symbolIdValue: { assetRef: { key: 'abc' } } } } }), { guidValue: { sessionID: 13, localID: 27700 } });
  assert.equal(doc.propValue({ value: {} }), null);
});

test('CSS: min/max size, vertical trim, NaN-free derived sizes', async () => {
  const { Converter } = await import('../src/convert.mjs');
  const conv = Object.create(Converter.prototype);
  conv.textSizing = 'fluid';
  const box = conv.boxCss({ type: 'FRAME', size: { x: 39, y: 80 }, stackMode: 'HORIZONTAL', stackCounterSizing: 'RESIZE_TO_FIT_WITH_IMPLICIT_SIZE', minSize: { value: { x: 0, y: 80 } } }, null, true, []);
  assert.equal(box['min-height'], '80px');
  assert.equal(box['min-width'], undefined);
  const { typographyCss } = await import('../src/tokens.mjs');
  assert.equal(typographyCss({ fontName: { family: 'Whyte', style: 'Regular' }, fontSize: 188, leadingTrim: 'CAP_HEIGHT' })['text-box'], 'trim-both cap alphabetic');
  const css = typographyCss({ fontName: { family: 'Inter', style: 'Regular' }, fontSize: 14, textDecoration: 'UNDERLINE', textUnderlineOffset: { value: 3, units: 'PIXELS' }, textDecorationThickness: { value: 1.5, units: 'PIXELS' } });
  assert.equal(css['text-underline-offset'], '3px');
  assert.equal(css['text-decoration-thickness'], '1.5px');
  const map = conv.overrideMap({ derivedSymbolData: [{ guidPath: { guids: [{ sessionID: 1, localID: 2 }] }, size: { x: NaN, y: NaN }, fillGeometry: [] }] });
  assert.equal(map.get('1:2').size, undefined);
});

test('a style override covering the whole text applies to the node (Link underline)', async () => {
  const { Converter } = await import('../src/convert.mjs');
  const conv = Object.create(Converter.prototype);
  conv.doc = { styleRef: ref => (ref?.guid?.localID === 9 ? { name: 'Body/Strong', fontName: { family: 'Inter', style: 'Bold' } } : null) };
  const n = { type: 'TEXT', textData: { characters: 'Files', characterStyleIDs: [1, 1, 1, 1, 1], styleOverrideTable: [{ styleID: 1, textDecoration: 'UNDERLINE', styleIdForText: { guid: { sessionID: 1, localID: 9 } } }] } };
  const out = conv.wholeTextStyle(n);
  assert.equal(out.textDecoration, 'UNDERLINE');
  assert.equal(out.fontName.style, 'Bold');
  assert.equal(out._textStyle.name, 'Body/Strong');
  // partial runs stay runs (the node is returned unchanged)
  const partial = { ...n, textData: { ...n.textData, characterStyleIDs: [1, 1, 0, 0, 0] } };
  assert.equal(conv.wholeTextStyle(partial), partial);
});

test('a linked text style wins over the layer\'s stale copy; relative line heights are whole pixels like Figma lays them out', { skip }, async () => {
  const f = await open();
  // the dialog's "View planned updates" label keeps "Inter Bold" on the layer; its text style (and Figma's layout) is Regular
  const out = mkdtempSync(join(tmpdir(), 'openfig-ts-'));
  try {
    const r = await f.getFrame('227:18235', { outDir: out, render: false });
    const html = readFileSync(join(out, 'index.html'), 'utf8'), css = readFileSync(join(out, 'styles.css'), 'utf8');
    const cls = html.match(/<p class="(text-\d+)[^"]*"[^>]*>View planned updates</)[1];
    const rule = css.match(new RegExp(`\\.${cls} \\{([^}]*)\\}`))[1];
    assert.match(rule, /font-weight: 400/);
    // 16px at 1.4 -> 22px (Figma: 5 lines in 110px), 24px at 1.2 -> 29px
    assert.match(readFileSync(join(out, 'tokens.css'), 'utf8') + css, /line-height: 22px/);
    assert.doesNotMatch(css, /line-height: 1\.4;/);
    assert.ok(r);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('search finds text set through component properties (instance paths that resolve)', { skip }, async () => {
  const f = await open();
  const hits = f.search('View planned updates');
  assert.ok(hits.length > 0);
  assert.match(hits[0].id, /^I\d+:\d+(;\d+:\d+)+$/);
  assert.equal(f.locate(hits[0].id).node.type, 'TEXT');
});

test('state differences leave out layers hidden in every instance (switched-off icons)', { skip }, async () => {
  const f = await open();
  const r = await f.getFrame('227:18235', { write: false });
  const button = r.meta.states.filter(s => s.component === 'Button');
  assert.ok(button.length);
  for (const s of button) for (const p of Object.keys(s.changes)) assert.doesNotMatch(p, /Star|^X$/, `${p} is hidden in the dialog's buttons`);
});

test('state differences keep swapped icons (matched by layer key, not name; image exports are opaque)', { skip }, async () => {
  const f = await open();
  const r = await f.getFrame('321:9718', { write: false });
  const hover = r.meta.states.find(s => s.component === 'Icon Button' && s.to?.State === 'Disabled');
  assert.ok(hover, 'Icon Button disabled state');
  assert.ok(hover.changes.Star, 'the icon (named Star in the component, swapped in the instances) still changes');
});

test('truncated text ends in an ellipsis after the last kept glyph', { skip }, async () => {
  const { SvgRenderer } = await import('../src/svg.mjs');
  const { Converter } = await import('../src/convert.mjs');
  const { loadFig } = await import('../src/doc.mjs');
  const d = await loadFig(SDS);
  const src = d.nodes.find(n => n.type === 'TEXT' && (n.textData?.characters || '').length > 12 && n.derivedTextData?.glyphs?.length > 12);
  const trunc = 6;
  const n = { ...src, textTruncation: 'ENDING', derivedTextData: { ...src.derivedTextData, truncationStartIndex: trunc } };
  const r = new SvgRenderer(d, new Converter(d, {}));
  r.render(src); // sets up defs and stats
  const svg = r.text(n);
  assert.match(svg, /<text [^>]*>…<\/text>/);
  const kept = src.derivedTextData.glyphs.filter(g => g.firstCharacter < trunc && g.commandsBlob != null).length;
  assert.ok((svg.match(/<use /g) || []).length <= kept, 'no glyphs past the truncation point');
});

test('verify_implementation lists UI-library style overrides (square, shadow-less dialog)', { skip, timeout: 180000 }, async (t) => {
  const { verifyImplementation, verifyReport, findBrowser } = await import('../src/verify.mjs');
  if (!findBrowser()) return t.skip('no Edge/Chrome');
  const f = await open();
  const out = mkdtempSync(join(tmpdir(), 'ofv-'));
  try {
    await f.getFrame('227:18235', { outDir: out });
    const clean = await verifyImplementation(f, '227:18235', join(out, 'index.html'));
    assert.equal(clean.styles.deviations.length, 0, verifyReport(clean));
    // what a library dialog with its own defaults looks like
    const { writeFileSync } = await import('fs');
    writeFileSync(join(out, 'styles.css'), readFileSync(join(out, 'styles.css'), 'utf8') + '\n.dialog-body { border-radius: 0 !important; box-shadow: none !important; outline: none !important; }\n');
    const r = await verifyImplementation(f, '227:18235', join(out, 'index.html'));
    const body = r.styles.deviations.find(d => d.name === 'Dialog Body');
    assert.ok(body, verifyReport(r));
    assert.deepEqual(body.diffs.map(d => d[0]).sort(), ['border', 'border-radius', 'shadow']);
    assert.match(verifyReport(r), /never by editing node_modules/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('verify_implementation tells text measuring from layout errors, and reports page problems', { skip, timeout: 180000 }, async (t) => {
  const { verifyImplementation, verifyReport, findBrowser } = await import('../src/verify.mjs');
  if (!findBrowser()) return t.skip('no Edge/Chrome');
  const { writeFileSync } = await import('fs');
  const f = await open();
  const out = mkdtempSync(join(tmpdir(), 'ofv-'));
  try {
    await f.getFrame('227:18235', { outDir: out });
    const page = join(out, 'index.html');
    // as an implementation would: hug-width texts measured by the browser (no pinned widths), the
    // heading's text 3px lower (a real error), and an image that doesn't load
    let html = readFileSync(page, 'utf8').replace(/(<p [^>]*style="[^"]*?); width: [\d.]+px(; height: [\d.]+px")/g, '$1$2');
    html = html.replace(/(data-name="Text Heading"[^>]*style=")/, '$1top: 3px; ').replace('</body>', '<img src="assets/missing.png" alt=""></body>');
    writeFileSync(page, html);
    const r = await verifyImplementation(f, '227:18235', page);
    const rep = verifyReport(r);
    assert.ok(r.geometry.textMeasuring.length > 0, rep);
    // nothing that moved vertically is put down to text measuring
    for (const d of r.geometry.textMeasuring) assert.ok(Math.abs(d.page[1] - d.figma[1]) <= 0.5 && Math.abs(d.page[3] - d.figma[3]) <= 0.5, JSON.stringify(d));
    assert.ok(r.geometry.deviations.some(d => d.name === 'Text Heading' && Math.abs(d.page[1] - d.figma[1] - 3) < 0.6), rep);
    assert.ok(r.problems.broken.some(u => /missing\.png/.test(u)), rep);
    assert.match(rep, /## Page problems\n- broken image: assets\/missing\.png/);
    assert.match(rep, /differ only by how the browser measures text/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('text width from Figma\'s glyph layout, and the icons inside instances named even without an Icon property', { skip }, async () => {
  const f = await open();
  const r = await f.getFrame('227:18235', { write: false, render: false });
  const all = []; const walk = s => { all.push(s); (s.children || []).forEach(walk); }; walk(r.spec);
  // a heading in a box that fills its column: the box is wider than the text
  const heading = all.find(s => s.type === 'TEXT' && s.text === 'Would you like to upgrade?');
  assert.deepEqual(heading.textInk, { x: 0, width: 301.31, lines: 1 });
  for (const s of all.filter(s => s.textInk)) assert.ok(s.textInk.width > 0 && s.textInk.lines >= 1, s.id);
  // the dialog's close button is an Icon Button whose icon is set to "X"
  // (it's a control with a hover background, so a box around its X icon, not one flattened image)
  assert.match(r.summary, /- Icon Button ×1 \([0-9:, ]+\) — Variant=Subtle, State=Default, Size=Small — icons: X$/m);
  assert.match(r.html, /<button class="icon-button"[^>]*>\s*<img src="assets\/x[-\d]*\.svg"/);
  assert.match(r.summary, /- Tag ×\d+ \([0-9:, ]+\) — .* — icons: X/);
  // icons are icon-sized SVGs by their component name: a checkbox lists its check mark, not itself
  assert.match(r.summary, /- Checkbox Field ×\d+ \([0-9:, ]+\) — .* — icons: Check$/m);
  assert.doesNotMatch(r.summary, /icons: [^\n]*\b(Checkbox|Vector|Line|Frame)\b/);
  const button = all.find(s => s.component?.name === 'Icon Button');
  assert.deepEqual(button.component.icons, ['X']);
});

test('Google Fonts links only for families that are on Google Fonts', async () => {
  const { onGoogleFonts, fontWarning } = await import('../src/fonts.mjs');
  assert.equal(onGoogleFonts('Inter'), true);
  assert.equal(onGoogleFonts('Helvetica Neue'), false);
  const w = fontWarning([{ family: 'Helvetica Neue', styles: ['Medium'], weights: [500], installed: false, missing: ['Medium'], files: [] }], { figPath: 'design.fig' });
  assert.doesNotMatch(w, /fonts\.google\.com/);
  assert.match(w, /not on Google Fonts/);
});
