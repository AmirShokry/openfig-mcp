// Preview harness: how to verify an implementation in the page it was added to when that page can't simply be
// opened (it needs a login, a backend or data). Every stack builds one differently, so this is guidance, not
// code: the agent builds the harness the project's own way, within the contract below.
import { createServer } from 'net';
import { join } from 'path';

export const HARNESS_DIR = '.openfig-harness';

/** A free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.unref();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

/** What get_preview_harness answers: how to render the page the screen is on, with only what can't run here mocked. */
export function harnessGuide({ root, frameId, name, width, height, port, route = '/' }) {
  const dir = join(root, HARNESS_DIR);
  const path = String(route || '/').startsWith('/') ? String(route || '/') : `/${route}`;
  return [
    `# Verifying "${name}" (${frameId}) in the page it is on`,
    '',
    'Verify your code where it lives: the page it was added to or changed on, rendered the way the app renders it, with the app\'s global styles (reset, base styles for body, a, button and headings, fonts, theme, the CSS framework\'s base layer, the UI library\'s CSS), its layout (header, sidebar, page container) and its providers. A global rule, a parent component or a UI library can override what you wrote, and the elements around yours, tagged or not, shape their computed styles. verify_implementation reads the computed styles of the page it opens, so it only sees those effects on the real page.',
    '',
    '## First choice: the app itself',
    'If the page opens in the running app (its dev server, at the page\'s route, signed in or not), you need no harness: pass that URL as "target" and the command that starts the dev server as "command".',
    '',
    '## When the page needs a login, a backend or data you don\'t have',
    'Build a harness that starts the app\'s own page and replaces only what can\'t run here. How depends on the project\'s framework and language; any way works if it meets the contract below. For example:',
    '- the app\'s own entry and router, started at the page\'s route by a page or a script in the harness folder that loads the mocks before the app;',
    '- the app\'s dev server with a mock layer loaded from outside the app\'s code: a mock service worker, a mock API server, a proxy, or an environment variable or flag the app already reads;',
    '- the stack\'s own preview tooling (a Storybook story, a dev-only route) when it renders the page with its real surroundings: the app\'s global styles, providers and layout.',
    'What to mock: the signed-in session (a mock user, tokens in storage, the auth provider with mock values), the backend\'s answers (with the design\'s content: texts, numbers, list items, images), and services that need keys or the network (maps, payments, analytics).',
    '',
    '## Harness contract',
    `1. It lives in ${dir} and doesn't change the app's code. Delete the folder when the verification is done.`,
    `2. One command serves it in the foreground on a URL (port ${port} is free). Pass both to verify_implementation as "command" and "target": it starts the server once and reuses it, and finish_verification stops it. Never start it in a background terminal.`,
    `3. It renders the whole page the screen is on, as the app does: the app's global styles, layout and providers, at the screen's width. The screen's element carries data-figma-id="${frameId}" (tag it in the app's code while you verify, like the other elements you tag).`,
    '4. Login, backend and data are replaced with mocks that show the content of the design.',
    '',
    `Only when the page can't be rendered at all: render the screen's component inside everything the page would give it (the app's global styles, its layout and providers), in an element sized ${Math.round(width)}×${Math.round(height)}px and tagged data-figma-id="${frameId}", and tell the user that the page itself wasn't verified.`,
    '',
    'Then verify with this call (a build or page error shows in the report: fix the harness and verify again):',
    '```json',
    JSON.stringify({ frame: frameId, target: `http://127.0.0.1:${port}${path}`, command: '<the command that serves the harness>', cwd: root }, null, 2),
    '```',
    'When done: delete the folder and call finish_verification with the files you changed (it stops the server).',
  ].join('\n');
}
