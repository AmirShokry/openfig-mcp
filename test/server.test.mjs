// Server options over real stdio, using the small fixtures (runs in CI without the sample file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname, resolve } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL, fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolveMaxChars, DEFAULT_MAX_CHARS } from '../src/server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bin = resolve(here, '..', 'bin', 'openfig-mcp.mjs');
const fixtures = join(here, 'fixtures');

async function connect(args, { cwd = tmpdir(), env = {}, roots } = {}) {
  const client = new Client({ name: 'test', version: '1.0.0' }, roots ? { capabilities: { roots: {} } } : undefined);
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map(r => ({ uri: pathToFileURL(r).href })) }));
  const childEnv = { ...process.env, ...env };
  if (!('OPENFIG_MCP_MAX_CHARS' in env)) delete childEnv.OPENFIG_MCP_MAX_CHARS;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, ...args], cwd, env: childEnv, stderr: 'ignore' }));
  const call = async (name, a = {}) => {
    const r = await client.callTool({ name, arguments: a });
    return { ...r, text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n') };
  };
  return { client, call };
}

test('resolveMaxChars: default, numbers, k suffix, invalid values', () => {
  assert.equal(resolveMaxChars(undefined), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars(''), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars('120000'), 120000);
  assert.equal(resolveMaxChars('120k'), 120000);
  assert.equal(resolveMaxChars('120_000'), 120000);
  assert.equal(resolveMaxChars(16000), 16000);
  assert.throws(() => resolveMaxChars('abc'), /Invalid max chars/);
  assert.throws(() => resolveMaxChars('100'), /at least/);
});

test('--max-chars caps every response; a per-call maxChars overrides it', async () => {
  const { client, call } = await connect([join(fixtures, 'basic-shapes.fig'), '--max-chars', '2000']);
  try {
    const small = await call('get_frame', { frame: (await call('list_frames')).text.match(/(\d+:\d+)/)[1], outDir: join(tmpdir(), 'openfig-mcp-maxchars') });
    assert.ok(!small.isError, small.text);
    assert.ok(small.text.length <= 2000, `got ${small.text.length} chars`);
    const tokens = await call('get_design_tokens', { format: 'json' });
    assert.ok(tokens.text.length <= 2000);
    const big = await call('get_design_tokens', { format: 'json', maxChars: 100000 });
    assert.ok(!/TRUNCATED/.test(big.text));
    const { tools } = await client.listTools();
    assert.match(JSON.stringify(tools.find(t => t.name === 'get_frame').inputSchema), /server default 2000/);
  } finally { await client.close(); }
});

test('OPENFIG_MCP_MAX_CHARS sets the budget', async () => {
  const { client } = await connect([join(fixtures, 'basic-shapes.fig')], { env: { OPENFIG_MCP_MAX_CHARS: '50k' } });
  try {
    const { tools } = await client.listTools();
    assert.match(JSON.stringify(tools.find(t => t.name === 'get_frame').inputSchema), /server default 50000/);
  } finally { await client.close(); }
});

test('an invalid --max-chars exits with a clear error', () => {
  const r = spawnSync(process.execPath, [bin, 'x.fig', '--max-chars', 'lots'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Invalid max chars "lots"/);
});

test('a relative file in args is resolved against the client workspace roots', async () => {
  // cwd has no such file; the client reports the fixtures folder as its workspace root
  const { client, call } = await connect(['clip-test.fig'], { cwd: tmpdir(), roots: [fixtures] });
  try {
    const r = await call('list_frames');
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /clip-test\.fig/);
  } finally { await client.close(); }
});

test('a truncated response says so and read_more returns the rest, part by part, until the end', async () => {
  const { storeResponse, page } = await import('../src/server.mjs');
  // a long response: 300 numbered lines
  const full = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const first = page(storeResponse(full), 0, 2000);
  assert.ok(first.length <= 2000, `first part of ${first.length} chars`);
  assert.match(first, /TRUNCATED: characters 0–\d+ of \d+ shown \(response limit 2000\)/);
  const { client, call } = await connect([join(fixtures, 'basic-shapes.fig'), '--max-chars', '2000']);
  try {
    const strip = t => t.replace(/\n\n… TRUNCATED:[\s\S]*$/, '').replace(/\n\n\(End of the response:[^)]*\)$/, '');
    let text = first, joined = '', parts = 0;
    for (;;) {
      assert.ok(text.length <= 2000, `part of ${text.length} chars`);
      const body = strip(text);
      assert.ok(parts === 0 || body.startsWith('line '), 'parts end on whole lines');
      joined += body;
      parts++;
      const m = text.match(/read_more with cursor "([a-f0-9]{16}:\d+)"/);
      if (!m) break;
      text = (await call('read_more', { cursor: m[1] })).text; // through the MCP server
    }
    assert.ok(parts > 5);
    assert.match(text, /End of the response/);
    assert.equal(joined, full);
    const bad = await client.callTool({ name: 'read_more', arguments: { cursor: 'nope' } });
    assert.ok(bad.isError);
    // a response that fits is returned as it is
    assert.equal(page(storeResponse('short'), 0, 2000), 'short');
  } finally { await client.close(); }
});
