// Interactive designs: component states, overlays and what verification can check (coverage, pixels, states
// laid out on instances, scrolling). The sample-file tests use ../new-samples/sample_interactive_*.fig and are
// skipped when those are absent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { FigFile } from '../src/index.mjs';
import { safePath } from '../src/util.mjs';
import { checkableLayers, coverageOf, diffRegions, verdict, screenFor, swappedConverter } from '../src/verify.mjs';
import { installSkill, skillSource } from '../src/skill.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sample = n => resolve(here, '..', '..', 'new-samples', `sample_interactive_${n}.fig`);
const skipUnless = n => ({ skip: !existsSync(sample(n)) && 'sample file not present' });

test('output folders get names Windows accepts (a node id has a colon)', () => {
  if (process.platform === 'win32') {
    assert.equal(safePath('x/43:448'), 'x/43-448');
    assert.equal(safePath('C:\\a\\b:c'), 'C:\\a\\b-c');
    assert.equal(safePath('\\\\server\\share\\a:b'), '\\\\server\\share\\a-b');
    assert.equal(safePath('D:'), 'D:');
  } else assert.equal(safePath('x/43:448'), 'x/43:448');
});

// boxes as figmaBoxes gives them: id → { x, y, w, h, type, parent, name, text, style }
const boxes = entries => new Map(entries.map(([id, b]) => [id, { name: id, style: {}, ...b }]));

test('verification counts what it could check: texts, sections and painted boxes, not icon parts', () => {
  const b = boxes([
    ['root', { x: 0, y: 0, w: 400, h: 300, type: 'FRAME' }],
    ['hero', { x: 0, y: 0, w: 400, h: 200, type: 'FRAME', parent: 'root' }],
    ['title', { x: 10, y: 10, w: 200, h: 30, type: 'TEXT', text: 'Hello', parent: 'hero' }],
    ['card', { x: 10, y: 50, w: 150, h: 100, type: 'FRAME', parent: 'hero', style: { background: '#fff' } }],
    ['icon', { x: 20, y: 60, w: 24, h: 24, type: 'FRAME', parent: 'card' }],
    ['path', { x: 20, y: 60, w: 24, h: 24, type: 'VECTOR', parent: 'icon', style: { background: '#000' } }],
    ['footer', { x: 0, y: 200, w: 400, h: 100, type: 'FRAME', parent: 'root' }],
    ['away', { x: 500, y: 0, w: 50, h: 50, type: 'TEXT', text: 'clipped', parent: 'root' }],
  ]);
  const layers = checkableLayers(b, 'root', 400, 300);
  assert.deepEqual(layers, { texts: ['title'], sections: ['hero', 'footer'], boxes: ['card'] });
  const cov = coverageOf(layers, new Set(['hero', 'title']), b, 'root');
  assert.equal(cov.sections.tagged, 1);
  assert.deepEqual(cov.sections.untagged.map(x => x.id), ['footer']);
  assert.deepEqual(cov.boxes.untagged.map(x => x.id), ['card']);
});

test('a wrapper with the same box as a tagged parent or child is checked through it', () => {
  // an overlay frame holding one group of its own size: one element on the page carries both
  const b = boxes([
    ['overlay', { x: 0, y: 0, w: 250, h: 762, type: 'FRAME' }],
    ['group', { x: 0, y: 0, w: 250, h: 762, type: 'GROUP', parent: 'overlay' }],
    ['panel', { x: 0, y: 0, w: 250, h: 762, type: 'RECTANGLE', parent: 'group', style: { background: '#000' } }],
    ['label', { x: 20, y: 300, w: 200, h: 40, type: 'TEXT', text: 'Casual', parent: 'group' }],
  ]);
  const layers = checkableLayers(b, 'overlay', 250, 762);
  assert.equal(coverageOf(layers, new Set(['label']), b, 'overlay').sections.untagged.length, 0, 'same box as the root');
  // a section wrapping a tagged child of its own size
  const c = boxes([
    ['root', { x: 0, y: 0, w: 400, h: 300, type: 'FRAME' }],
    ['wrap', { x: 0, y: 0, w: 400, h: 100, type: 'FRAME', parent: 'root' }],
    ['nav', { x: 0, y: 0, w: 400, h: 100, type: 'FRAME', parent: 'wrap', style: { background: '#eee' } }],
  ]);
  assert.equal(coverageOf(checkableLayers(c, 'root', 400, 300), new Set(['nav']), c, 'root').sections.tagged, 1);
  assert.equal(coverageOf(checkableLayers(c, 'root', 400, 300), new Set(), c, 'root').sections.tagged, 0);
});

test('differing pixels are grouped into regions named after the layer they are in', () => {
  const w = 200, h = 100, mask = new Uint8Array(w * h);
  for (let y = 10; y < 40; y++) for (let x = 120; x < 180; x++) mask[y * w + x] = 1;   // a block in the button
  for (let y = 60; y < 70; y++) for (let x = 10; x < 90; x++) mask[y * w + x] = 2;     // a fallback-font text
  const b = boxes([
    ['root', { x: 0, y: 0, w, h, type: 'FRAME' }],
    ['button', { x: 110, y: 0, w: 80, h: 50, type: 'INSTANCE', parent: 'root' }],
    ['caption', { x: 8, y: 58, w: 90, h: 14, type: 'TEXT', text: 'Caption', font: 'Gone Sans', parent: 'root' }],
  ]);
  const regions = diffRegions(mask, w, h, b, { tagged: new Set(['caption']), fontsMissing: new Set(['Gone Sans']) });
  assert.equal(regions[0].layer.id, 'button');
  assert.equal(regions[0].layer.tagged, false);
  const font = regions.find(r => r.layer?.id === 'caption');
  assert.ok(font && font.fontOnly, 'the text region is all fallback-font pixels');
});

test('the result says "matches" only when everything checkable was checked and matched', () => {
  const base = {
    page: { sizeOk: true }, geometry: { tagged: 10, deviations: [] }, styles: { deviations: [] }, missingText: [], problems: {},
    pixels: { differingPct: 3, fontPct: 2.5 }, coverage: { texts: { untagged: [] }, sections: { untagged: [] }, boxes: { untagged: [] } },
  };
  assert.equal(verdict(base).done, true, 'differences only inside fallback-font texts');
  assert.deepEqual(verdict({ ...base, pixels: { differingPct: 3, fontPct: 0.5 } }).reasons, ['2.5% of the pixels differ (outside texts in fallback fonts)']);
  assert.match(verdict({ ...base, coverage: { ...base.coverage, sections: { untagged: [{ id: '1:2' }] } } }).reasons.join(), /not tagged/);
  assert.deepEqual(verdict({ ...base, geometry: { tagged: 0, deviations: [] } }).reasons, ['nothing tagged']);
});

test('the agent skill installs where Copilot and Claude Code look for skills', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofm-skill-'));
  try {
    const a = installSkill(dir);
    assert.equal(a.file, join(dir, '.github', 'skills', 'implement-figma-design', 'SKILL.md'));
    assert.equal(a.updated, false);
    assert.equal(installSkill(dir).updated, true);
    assert.ok(existsSync(installSkill(dir, 'claude').file));
    const text = readFileSync(a.file, 'utf8');
    const front = text.split('---')[1];
    assert.match(front, /^name: implement-figma-design$/m, 'the name matches its folder');
    const desc = front.match(/^description: (.*)$/m)[1];
    assert.ok(desc.length <= 1024, 'description within the 1024-character limit');
    assert.equal(text, readFileSync(skillSource(), 'utf8'));
    assert.throws(() => installSkill(join(dir, 'nope')), /No such folder/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hover overlays are in the summary\'s interactions; list_frames gives each frame\'s place on the canvas (sample_interactive_1)', skipUnless(1), async () => {
  const f = await FigFile.open(sample(1));
  const r = await f.getFrame('43:284', { write: false, render: false });
  const overlays = r.meta.interactions.flatMap(i => i.interactions.filter(x => x.action === 'OVERLAY').map(x => [i.id, x.trigger, x.target.id]));
  assert.deepEqual(overlays.map(o => o[2]), ['43:448', '43:449', '43:450', '43:451', '43:452']);
  assert.deepEqual([...new Set(overlays.map(o => o[1]))], ['ON_HOVER']);
  assert.match(r.summary, /## Interactions[\s\S]*"Rectangle 7" \(43:290\): while hovering → opens overlay\/modal "Frame 1" \(43:448\)/);
  assert.doesNotMatch(r.summary, /SCOPE/);
  // what is drawn next to the frame (here a palette of the five tints): list_frames says where everything is
  const all = f.listFrames({});
  assert.equal(all.find(x => x.id === '159:6')?.at, '1331,395');
  assert.equal(all.find(x => x.id === '43:284')?.at, '842,720');
  // an overlay is checked at the size of the screen that opens it
  const node = id => f.locate(id).node;
  assert.equal(screenFor(f.doc, node('43:448'), '43:448')?.name, 'MacBook Pro - 1');
  assert.equal(screenFor(f.doc, node('43:284'), '43:284'), null);
});

test('states switched by layers inside a component (sample_interactive_2)', skipUnless(2), async () => {
  const f = await FigFile.open(sample(2));
  const r = await f.getFrame('1:732', { write: false, render: false });
  // each menu is opened by a dropdown inside the header instance, not by the header itself
  const opened = r.meta.states.filter(s => s.component === 'Header Navigation' && s.layer?.ids?.length);
  assert.deepEqual(opened.map(s => s.toId).sort(), ['1:365', '1:398', '1:419', '1:440', '1:461']);
  const product = opened.find(s => s.toId === '1:440');
  assert.equal(product.trigger, 'ON_CLICK');
  assert.deepEqual(product.layer.ids, ['I1:793;89:8717']);
  assert.match(r.summary, /State changes that need JavaScript[\s\S]*Header Navigation \[State=Enabled\] on click on "Select Dropdown" \(I1:793;89:8717\) → \[State=Product Active\] \(1:440\)/);
  assert.match(r.summary, /## Scrolling\n- "Header Navigation" \(1:793\): sticky/);
  // the other widths: found by name
  assert.deepEqual(f.listFrames({ query: 'home' }).map(x => x.id).sort(), ['1:732', '1:860', '1:998']);
  // a state of the header is checked at the size of the screen that uses it
  assert.equal(screenFor(f.doc, f.locate('1:440').node, '1:440')?.name, 'Home / Desktop');
});

test('a state checked on an instance shows the instance with that variant, its own content kept (sample_interactive_2)', skipUnless(2), async () => {
  const f = await FigFile.open(sample(2));
  const doc = f.doc;
  const texts = (conv, ref) => {
    const { node, ctx } = f.locate(ref);
    const { root, cleanup } = conv.materialize(node, ctx);
    try {
      const out = [];
      const walk = n => { if (n.type === 'TEXT') out.push({ text: n.textData?.characters, fill: n.fillPaints?.[0]?.color }); for (const c of doc.children(n)) walk(c); };
      walk(root);
      return { size: [root.size.x, root.size.y], texts: out };
    } finally { cleanup(); }
  };
  // a primary button: dark with a white label; its hover variant is white with a dark label
  const plain = texts(new (await import('../src/convert.mjs')).Converter(doc), '1:743');
  const hover = texts(swappedConverter(doc, f.locate('1:743').node, doc.node('1:164')), '1:743');
  assert.equal(hover.texts[0].text, plain.texts[0].text, 'the instance\'s own label, not the variant\'s "Button"');
  assert.notEqual(plain.texts[0].text, 'Button');
  assert.deepEqual(hover.size, plain.size, 'the width its label gives it');
  assert.notDeepEqual(hover.texts[0].fill, plain.texts[0].fill, 'the hover label colour: a record repeating the old value is no override');
  // the header grows to the open menu's height: an axis the instance didn't resize follows the variant
  const header = texts(swappedConverter(doc, f.locate('1:793').node, doc.node('1:440')), '1:793');
  assert.deepEqual(header.size, [1440, 346]);
  assert.ok(header.texts.some(x => x.text === 'Pricing'), 'the menu\'s items');
});

test('auto layout run again puts every layer where Figma put it (sample_interactive_2)', skipUnless(2), async () => {
  const { Converter } = await import('../src/convert.mjs');
  const { relayout } = await import('../src/layout.mjs');
  const f = await FigFile.open(sample(2));
  const doc = f.doc, conv = new Converter(doc);
  const key = g => `${g.sessionID}:${g.localID}`;
  const kidsOf = n => doc.deck.childrenMap.get(key(n.guid)) || [];
  let laid = 0, off = [];
  for (const inst of doc.nodes.filter(n => n.type === 'INSTANCE' && n.visible !== false)) {
    const { root, cleanup } = conv.materialize(inst, { levels: [], props: new Map() });
    try {
      const was = new Map();
      const snap = n => { was.set(n, [n.transform?.m02 || 0, n.transform?.m12 || 0, n.size?.x || 0, n.size?.y || 0]); kidsOf(n).forEach(snap); };
      snap(root);
      relayout(root, kidsOf);
      const cmp = (n, p) => {
        if (p && (p.stackMode === 'HORIZONTAL' || p.stackMode === 'VERTICAL') && !p._keepLayout && n.stackPositioning !== 'ABSOLUTE') {
          laid++;
          const now = [n.transform?.m02 || 0, n.transform?.m12 || 0, n.size?.x || 0, n.size?.y || 0];
          if (now.some((v, i) => Math.abs(v - was.get(n)[i]) > 0.5)) off.push(`${n._fid} ${was.get(n)} -> ${now}`);
        }
        for (const k of kidsOf(n)) cmp(k, n);
      };
      cmp(root, null);
    } finally { cleanup(); }
  }
  assert.ok(laid > 500, `${laid} layers laid out`);
  assert.deepEqual(off, [], 'Figma\'s stored layout reproduced');
});

test('a state on an instance is laid out again like Figma, with the overrides Figma keeps (sample_interactive_0)', skipUnless(0), async () => {
  const f = await FigFile.open(sample(0));
  const doc = f.doc;
  const tree = (ref, variant) => {
    const { node, ctx } = f.locate(ref);
    const { root, cleanup } = swappedConverter(doc, node, doc.node(variant)).materialize(node, ctx);
    try {
      const out = { size: [root.size.x, root.size.y], kids: doc.children(root).map(c => ({ name: c.name, x: c.transform.m02, y: c.transform.m12, w: c.size.x, text: c.textData?.characters, fill: c.fillPaints?.[0]?.color })) };
      return out;
    } finally { cleanup(); }
  };
  const near = (a, b) => Math.abs(a - b) < 0.5;
  // a CTA in a card (overrides from the card): on hover the label is 20px instead of 24px and the gap 33px; the
  // instance is wider than the variant, so Figma centers the icon and the smaller "Subscribe" again
  const cta = tree('I87:27486;30:4450', '16:2893');
  const [icon, label] = cta.kids;
  assert.equal(label.text, 'Subscribe');
  assert.ok(near(label.w, 100.57) && near(label.x, 117.21) && near(icon.x, 51.21), JSON.stringify(cta));
  // "Sign up": the icon is off by a component property and the width hugs the label; both stay on hover
  const sign = tree('305:26360', '12:2853');
  assert.deepEqual(sign.kids.map(k => k.name), ['Button'], 'the icon stays hidden');
  assert.ok(near(sign.size[0], 128.13) && near(sign.kids[0].x, 25), JSON.stringify(sign));
  // a white label whose hover variant is purple: an override of a value the variants don't share gives way
  const lab = tree('305:26338', '21:4249');
  assert.equal(lab.kids[0].text, 'Sell');
  assert.deepEqual([lab.kids[0].fill.r, lab.kids[0].fill.g, lab.kids[0].fill.b].map(v => Math.round(v * 255)), [111, 66, 193]);
});

test('a sticky header that scrolls away is found (sample_interactive_2)', skipUnless(2), async t => {
  const { verifyImplementation, verifyReport, findBrowser } = await import('../src/verify.mjs');
  if (!findBrowser()) return t.skip('no Edge/Chrome');
  const f = await FigFile.open(sample(2));
  const dir = mkdtempSync(join(tmpdir(), 'ofm-sticky-'));
  try {
    // the header (1:793) sticks at the top in Figma; overflow: hidden on a wrapper stops position: sticky
    const page = wrap => `<!doctype html><body style="margin:0"><div data-figma-id="1:732" style="width:1440px;${wrap}"><header data-figma-id="1:793" style="position:sticky;top:0;height:96px;background:#111"></header><main style="height:5200px"></main></div></body>`;
    const { writeFileSync } = await import('fs');
    writeFileSync(join(dir, 'broken.html'), page('overflow:hidden'));
    writeFileSync(join(dir, 'ok.html'), page(''));
    const broken = await verifyImplementation(f, '1:732', join(dir, 'broken.html'));
    assert.equal(broken.scrolling.failed.length, 1, JSON.stringify(broken.scrolling));
    assert.match(verifyReport(broken), /Doesn't stay in place when the page scrolls[\s\S]*1:793 "Header Navigation": sticky in Figma/);
    const ok = await verifyImplementation(f, '1:732', join(dir, 'ok.html'));
    assert.deepEqual([ok.scrolling.tagged, ok.scrolling.failed.length], [1, 0], JSON.stringify(ok.scrolling));
    assert.match(verifyReport(ok), /Scrolling: 1 sticky \/ fixed element stay in place/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a global rule overriding the code shows by name: a text is checked where it is drawn (sample_interactive_1)', skipUnless(1), async t => {
  const { verifyImplementation, verifyReport, findBrowser } = await import('../src/verify.mjs');
  if (!findBrowser()) return t.skip('no Edge/Chrome');
  const { writeFileSync } = await import('fs');
  const f = await FigFile.open(sample(1));
  const out = mkdtempSync(join(tmpdir(), 'ofm-global-'));
  try {
    await f.getFrame('43:448', { outDir: out });
    const page = join(out, 'index.html');
    const clean = await verifyImplementation(f, '43:448', page, { base: out });
    assert.equal(clean.styles.deviations.length, 0, verifyReport(clean));
    // a project's global stylesheet, and the card's "View All" rendered as a link inside its text element
    writeFileSync(join(out, 'global.css'), ':root { letter-spacing: 0.18px; }\na { color: #aa3bff; font-weight: 500; }\n');
    writeFileSync(page, readFileSync(page, 'utf8').replace('</head>', '<link rel="stylesheet" href="global.css">\n</head>')
      .replace(/(<p\b[^>]*data-id="43:376"[^>]*>)([^<]+)(<\/p>)/, '$1<a href="#">$2</a>$3'));
    const r = await verifyImplementation(f, '43:448', page, { base: out });
    const d = r.styles.deviations.find(x => x.id === '43:376');
    assert.ok(d, verifyReport(r));
    assert.deepEqual(d.diffs.map(x => x[0]).sort(), ['color', 'font-weight']);
    const rep = verifyReport(r);
    assert.match(rep, /\| 43:376 \| TEXT "View All" \| color \| #ffffff \| #aa3bff \(on the <a> inside\) \| `a \{ color: rgb\(170, 59, 255\) \}` — global\.css:2 \|/);
    assert.match(rep, /The "set by" column is the rule the browser applied/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('an unset right or bottom padding is 0, not the left or top one (sample_interactive_0)', skipUnless(0), async () => {
  const f = await FigFile.open(sample(0));
  const r = await f.getFrame('87:18569', { write: false, render: false, maxChars: 1e7 });
  assert.match(r.fullCss ?? r.css, /\.selection \{[^}]*padding: 21px 0px 0px 0px;/);
});

test('a copy of the screen holding its links shows them in list_frames and get_outline, and a large frame is split into its real sections (sample_interactive_0)', skipUnless(0), async () => {
  const f = await FigFile.open(sample(0));
  const r = await f.getFrame('87:27415', { write: false, render: false });
  const mine = r.meta.interactions.reduce((a, i) => a + i.interactions.length, 0);
  const copy = f.listFrames({}).find(x => x.id === '162:91525');
  assert.ok(copy.name === 'Home Page' && copy.links > mine, JSON.stringify(copy));
  assert.match((await f.outline('162:91525')).text, /→ [^\n]*Log in/);
  assert.ok(r.meta.layout.large);
  // "Frame 385" wraps most of the page: its children are the sections
  assert.ok(r.sections.length >= 8);
  assert.ok(r.sections.some(s => s.name === 'Product' && s.parent === 'Frame 385'));
  // a card's state is checked at the width of the page that uses it, not of its component set
  assert.equal(screenFor(f.doc, f.locate('80:12844').node, '80:12844')?.name, 'Home Page');
});
