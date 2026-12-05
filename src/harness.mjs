// Preview harness blueprint. When the page that implements a frame sits behind a login or needs a backend,
// the agent previews it through a small harness page that renders just that component (with mock
// providers, props and network answers). This module gives a worked example to start from (React with
// Vite, or React served by esbuild) with the frame's id, size, port and paths filled in; the agent writes
// it to <project>/.openfig-harness/, completes it for the project (and adapts the entry for other
// frameworks), and deletes the folder when the verification is done.
import { existsSync, readFileSync, realpathSync } from 'fs';
import { createRequire } from 'module';
import { createServer } from 'net';
import { dirname, join, relative, resolve, sep } from 'path';

export const HARNESS_DIR = '.openfig-harness';

const posix = p => p.split(sep).join('/');

/** A free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.unref();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

/** What the blueprint needs to know about the project: framework, TypeScript, Vite / esbuild binaries. */
export function detectProject(root) {
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { /* no package.json */ }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const req = createRequire(join(root, 'package.json'));
  const bin = (pkgName, file) => { try { const b = join(dirname(req.resolve(`${pkgName}/package.json`)), file); return existsSync(b) ? b : null; } catch { return null; } };
  const framework = deps.vue ? 'vue' : deps.svelte ? 'svelte' : deps['solid-js'] ? 'solid' : deps['@angular/core'] ? 'angular' : deps.preact && !deps.react ? 'preact' : deps.react || deps.next ? 'react' : null;
  return { framework, next: !!deps.next, typescript: !!deps.typescript || existsSync(join(root, 'tsconfig.json')), vite: bin('vite', 'bin/vite.js'), esbuild: bin('esbuild', 'bin/esbuild') };
}

/**
 * The blueprint: files (path -> content) for a React harness of the frame, plus the command and URL
 * that serve it. `engine` is "vite" (the project's own Vite config: plugins, aliases, CSS) or "esbuild"
 * (no Vite in the project; reads tsconfig paths, bundles CSS imports).
 */
export async function harnessBlueprint(projectRoot, { component, exportName = 'default', frameId, width, height, engine } = {}) {
  // the real path: Vite compares module paths with it (8.3 short names like C:\USERS\ABC~1 would not match)
  const root = realpathSync.native(resolve(projectRoot));
  const info = detectProject(root);
  const use = engine || (info.vite ? 'vite' : 'esbuild');
  const slug = String(frameId || 'preview').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'preview';
  const dir = join(root, HARNESS_DIR, slug);
  const port = await freePort();
  const ts = info.typescript;
  const x = ts ? 'ts' : 'js', jx = ts ? 'tsx' : 'jsx';
  const target = component ? resolve(root, component) : null;
  const compImport = target ? (() => { const r = posix(relative(dir, target)).replace(/\.(tsx?|jsx?|mjs)$/, ''); return r.startsWith('.') ? r : `./${r}`; })() : '../../src/REPLACE/WITH/THE/COMPONENT';
  const imp = exportName && exportName !== 'default' ? `import { ${exportName} as Screen } from '${compImport}';` : `import Screen from '${compImport}';`;
  const W = Math.round(width), H = Math.round(height);
  const files = {};
  files[`main.${jx}`] = `import './mocks';
import { createRoot } from 'react-dom/client';
${imp}
import { Providers } from './providers';
import props from './props';

// The frame: sized like the design and tagged with its id, so verify_implementation finds it.
createRoot(document.getElementById('root')${ts ? '!' : ''}).render(
  <Providers>
    <div data-figma-id="${frameId}" style={{ width: ${W}, height: ${H}, position: 'relative', overflow: 'hidden' }}>
      <Screen {...props} />
    </div>
  </Providers>,
);
`;
  files[`providers.${jx}`] = `// COMPLETE: wrap the screen with the app's own providers, given mock values, so it renders without a
// login: router (MemoryRouter / createMemoryRouter at the screen's route), theme (the app's ThemeProvider +
// theme), data (QueryClientProvider / store Provider), auth (the app's AuthContext with a signed-in mock
// user), i18n… And import the app's global styles (reset, fonts, tokens, Tailwind entry).
// import '../../src/index.css';
// import { AuthContext } from '../../src/auth/AuthContext';
${ts ? "import type { ReactNode } from 'react';\n" : ''}
export function Providers({ children }${ts ? ': { children: ReactNode }' : ''}) {
  return (
    // <AuthContext.Provider value={{ user: { id: 1, name: 'Jane Doe' }, isAuthenticated: true }}>
    <>{children}</>
    // </AuthContext.Provider>
  );
}
`;
  files[`props.${x}`] = `// COMPLETE: the screen's props, with the content shown in the design (texts, numbers, list items).
export default {
};
`;
  files[`mocks.${x}`] = `// COMPLETE: answers for the requests the screen makes, with the data shown in the design, so it renders
// without a backend. Requests that match no route go to the network as usual.
const routes${ts ? ': Array<[RegExp, (url: string, init?: RequestInit) => unknown]>' : ''} = [
  // [/\\/api\\/me$/, () => ({ id: 1, name: 'Jane Doe' })],
  // [/\\/api\\/items/, () => ({ items: [{ id: 1, title: 'First item' }] })],
];

const realFetch = window.fetch.bind(window);
window.fetch = async (input${ts ? ': RequestInfo | URL' : ''}, init${ts ? '?: RequestInit' : ''}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  for (const [re, reply] of routes) {
    if (re.test(url)) return new Response(JSON.stringify(await reply(url, init)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
};

// Tokens or flags the app reads from storage at startup:
// localStorage.setItem('token', 'preview');
${ts ? '\nexport {};\n' : ''}`;
  const html = (head, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Preview</title>
<link rel="icon" href="data:,">
<style>html, body { margin: 0; } #root { width: max-content; }</style>
${head}</head>
<body>
<div id="root"></div>
${body}
</body>
</html>
`;
  const q = s => `"${s}"`;
  let command;
  if (use === 'vite') {
    files['index.html'] = html('', `<script type="module" src="/main.${jx}"></script>`);
    files['vite.config.mjs'] = `// Serves the harness with the project's own Vite config (plugins, aliases, CSS), rooted in this folder.
import { resolve } from 'node:path';
import { defineConfig, loadConfigFromFile, mergeConfig } from 'vite';

const projectRoot = ${JSON.stringify(posix(root))};
const harnessRoot = ${JSON.stringify(posix(dir))};

export default defineConfig(async (env) => {
  const loaded = await loadConfigFromFile(env, undefined, projectRoot).catch(() => null);
  const { root, base, build, server, preview, publicDir, ...app } = loaded?.config || {};
  return mergeConfig(app, {
    root: harnessRoot,
    base: '/',
    envDir: app.envDir || projectRoot,
    publicDir: publicDir === false ? false : resolve(projectRoot, publicDir || 'public'),
    clearScreen: false,
    server: { host: '127.0.0.1', port: ${port}, strictPort: true, open: false, hmr: false, fs: { allow: [projectRoot] } },
  });
});
`;
    command = info.vite ? `${q(process.execPath)} ${q(info.vite)} --config ${q(join(dir, 'vite.config.mjs'))}` : `npx --yes vite --config ${q(join(dir, 'vite.config.mjs'))}`;
  } else {
    files['index.html'] = html('<link rel="stylesheet" href="/out/main.css">\n', '<script src="/out/main.js"></script>');
    const loaders = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'woff', 'woff2', 'ttf', 'otf'].map(e => `--loader:.${e}=file`).join(' ');
    command = `${info.esbuild ? q(info.esbuild) : 'npx --yes esbuild@0.25'} ${q(join(dir, `main.${jx}`))} --bundle --outdir=${q(join(dir, 'out'))} --servedir=${q(dir)} --serve=127.0.0.1:${port} --jsx=automatic ${loaders} --log-level=warning`;
  }
  return { dir, root, engine: use, framework: info.framework, next: info.next, url: `http://127.0.0.1:${port}/`, command, files };
}
