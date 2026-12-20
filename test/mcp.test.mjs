// End-to-end: spawn the MCP server over stdio exactly like VS Code does, and call every tool.
// Uses FIG_SAMPLE (default: ../samples/*.fig next to this package) — skipped when absent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdtempSync, rmSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const samplesDir = resolve(pkg, '..', 'samples');
const SAMPLE = process.env.FIG_SAMPLE || (existsSync(samplesDir) ? readdirSync(samplesDir).filter(f => f.endsWith('.fig')).map(f => join(samplesDir, f))[0] : null);
const skip = !SAMPLE || !existsSync(SAMPLE) ? 'no sample .fig (set FIG_SAMPLE)' : false;

let client, out;
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (r.isError) throw new Error(`${name} failed: ${text}`);
  return { ...r, text };
};

before(async () => {
  if (skip) return;
  out = mkdtempSync(join(tmpdir(), 'openfig-mcp-test-'));
  // no file argument: the server must find the .fig in its working directory on its own
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(pkg, 'bin', 'openfig-mcp.mjs')], cwd: dirname(SAMPLE), stderr: 'ignore' }));
});
after(async () => { await client?.close(); if (out) rmSync(out, { recursive: true, force: true }); });

test('exposes all tools and the implement_frame prompt', { skip }, async () => {
  const { tools } = await client.listTools();
  const names = tools.map(t => t.name).sort();
  assert.deepEqual(names, ['check_fonts', 'export_svg', 'finish_verification', 'verify_implementation', 'get_component', 'get_design_tokens', 'get_frame', 'get_outline', 'get_preview_harness', 'get_prototype_flows', 'read_more', 'list_components', 'list_fig_files', 'list_frames', 'render_frame', 'search_nodes'].sort());
  const { prompts } = await client.listPrompts();
  assert.ok(prompts.some(p => p.name === 'implement_frame'));
  // the last pass before the work is done: every element, computed values, every state
  const { messages } = await client.getPrompt({ name: 'implement_frame', arguments: { frame: 'Login' } });
  const promptText = messages[0].content.text;
  assert.match(promptText, /FINAL CHECK/);
  for (const k of ['vertical and horizontal gap', 'computed styles', 'hover, pressed / active, focus', 'visited links', 'shadow', 'decoration', 'Strokes']) assert.ok(promptText.includes(k), k);
  assert.match(client.getInstructions() || '', /FINAL CHECK/);
  // links are passed to the tools, never opened
  assert.match(client.getInstructions() || '', /FIGMA LINKS: pass a figma\.com link[^\n]*Don't open or fetch the link yourself/);
});

test('finds the .fig file without being told', { skip }, async () => {
  const r = await call('list_fig_files');
  assert.match(r.text, /\.fig/);
});

let frameId;
test('list_frames returns screens with ids', { skip }, async () => {
  const r = await call('list_frames');
  const m = r.text.match(/- (\d+:\d+)\s+screen\s+"([^"]+)"\s+(\d+)x(\d+)/);
  assert.ok(m, r.text.slice(0, 500));
  frameId = process.env.FIG_FRAME || m[1];
});

test('get_frame returns summary + html/css and writes the export folder', { skip }, async () => {
  const r = await call('get_frame', { frame: frameId, outDir: join(out, 'frame') });
  assert.match(r.text, /## Fonts/);
  assert.match(r.text, /```html/);
  assert.match(r.text, /```css/);
  for (const f of ['index.html', 'styles.css', 'tokens.css', 'spec.json', 'DESIGN.md', 'preview.png']) assert.ok(existsSync(join(out, 'frame', f)), `missing ${f}`);
  const spec = JSON.parse(readFileSync(join(out, 'frame', 'spec.json'), 'utf8'));
  assert.ok(spec.stats.nodes > 0);
  assert.ok(r.text.length < 60000, 'response respects the default budget');
});

test('get_outline: one line per layer with size, position and text; depth limits it', { skip }, async () => {
  const full = await call('get_outline', { frame: frameId });
  const lines = full.text.split('\n').slice(1);
  assert.match(lines[0], new RegExp(`^${frameId}  frame  ".*"  [\\d.]+×[\\d.]+ @0,0`));
  assert.ok(lines.some(l => /^\s+\S+  text  ".*"  [\d.]+×[\d.]+ @[-\d.]+,[-\d.]+.*  ".*"/.test(l)), 'text layers show their text');
  const top = await call('get_outline', { frame: frameId, depth: 1 });
  assert.ok(top.text.split('\n').length < lines.length);
  assert.match(top.text, /deeper layer\(s\) not shown/);
  assert.ok(top.text.split('\n').slice(1).filter(l => !/^…/.test(l)).every(l => /^(\S|  \S)/.test(l)), 'nothing deeper than depth 1');
});

test('get_frame accepts a Figma URL', { skip }, async () => {
  const url = `https://www.figma.com/design/abc/File?node-id=${frameId.replace(':', '-')}&t=x`;
  const r = await call('get_frame', { frame: url, includeHtml: false, outDir: join(out, 'url') });
  assert.match(r.text, new RegExp(frameId));
});

test('render_frame returns a PNG image', { skip }, async () => {
  const r = await call('render_frame', { frame: frameId, maxSize: 600 });
  const img = r.content.find(c => c.type === 'image');
  assert.ok(img && img.mimeType === 'image/png');
  assert.equal(Buffer.from(img.data, 'base64').subarray(1, 4).toString(), 'PNG');
});

test('design tokens as css and json', { skip }, async () => {
  const css = await call('get_design_tokens');
  assert.match(css.text, /:root \{/);
  const j = JSON.parse((await call('get_design_tokens', { format: 'json' })).text);
  assert.ok(Array.isArray(j.colors) && Array.isArray(j.typography) && Array.isArray(j.variables));
});

test('components, component detail, search, flows, svg', { skip }, async () => {
  const list = await call('list_components');
  const name = list.text.match(/"([^"]+)" component-set/)?.[1];
  assert.ok(name, 'has component sets');
  const comp = await call('get_component', { component: name, outDir: join(out, 'comp') });
  assert.match(comp.text, /## Variants/);
  const s = await call('search_nodes', { query: 'a', limit: 5 });
  const nodeId = s.text.match(/- (\d+:\d+) /)?.[1];
  assert.ok(nodeId);
  await call('get_prototype_flows');
  const vec = (await call('search_nodes', { query: 'Vector', limit: 1 })).text.match(/- (\d+:\d+) /)?.[1];
  if (vec) assert.match((await call('export_svg', { node: vec })).text, /<svg/);
});

test('errors are reported as tool errors, not crashes', { skip }, async () => {
  const r = await client.callTool({ name: 'get_frame', arguments: { frame: 'definitely-not-a-frame-xyz' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No frame named/);
});
