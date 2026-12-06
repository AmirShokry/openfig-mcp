// A local stand-in for figma.com and a company identity provider, for testing link mode without touching
// Figma. It reproduces what the real site does (as recorded on real Figma): the files page redirects to
// /login when signed out; /login offers single sign-on, which sends the email to the identity provider
// (another origin); the provider signs in silently (managed PC) or asks for a click; the editor has
// Main menu > File > Save local copy…, which downloads the .fig. Special file keys:
//   NotFoundKey00 -> "couldn't find that one"; NoAccessKey00 -> request access; NoCopyKey0000 -> File menu
//   without Save local copy; BrokenKey0000 -> a download that isn't a .fig; NeverLoads000 -> the editor never loads.
import { createServer } from 'http';

const page = (title, body, script = '') => `<!doctype html><html><head><title>${title}</title></head><body>${body}<script>${script}</script></body></html>`;
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map(c => c.split('=')));

const EDITOR = name => page(`${name} – Figma`, `
  <button aria-label="Main menu" id="mm">≡</button>
  <div id="menu" role="menu" hidden>
    <div role="menuitem" aria-haspopup="menu" id="file">File</div>
    <div role="menuitem">Edit</div>
  </div>
  <div id="sub" role="menu" hidden></div>
  <canvas width="300" height="200"></canvas>`, `
  const key = location.pathname.split('/')[2];
  const items = key === 'NoCopyKey0000' ? ['New', 'Duplicate', 'Export…'] : ['New', 'Duplicate', 'Save local copy…', 'Export…'];
  document.getElementById('mm').onclick = () => { document.getElementById('menu').hidden = false; };
  const sub = document.getElementById('sub');
  const open = () => { sub.innerHTML = items.map(t => '<div role="menuitem">' + t + '</div>').join(''); sub.hidden = false;
    [...sub.children].forEach(el => el.onclick = () => { if (/^Save local copy/.test(el.textContent)) { const a = document.createElement('a'); a.href = '/download/' + key; document.body.append(a); a.click(); } }); };
  document.getElementById('file').onmouseenter = open; document.getElementById('file').onclick = open;
  // Actions search (Ctrl+K / Cmd+K): type a command, Enter runs it
  let typed = null;
  addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { typed = ''; return; }
    if (typed === null) return;
    if (e.key === 'Enter') {
      if (/save local copy/i.test(typed) && items.some(t => /^Save local copy/.test(t))) { const a = document.createElement('a'); a.href = '/download/' + key; document.body.append(a); a.click(); }
      typed = null;
    } else if (e.key.length === 1) typed += e.key;
  });`);

/**
 * Start the fake. options: { fig: Buffer (the .fig to serve), name, sso: 'silent' | 'click' | 'none', hideMainMenu }
 * Returns { origin, idp, close, stats }.
 */
export async function startFakeFigma({ fig, name = 'Test File', sso = 'silent', hideMainMenu = false } = {}) {
  const stats = { downloads: 0, ssoEmails: [], signins: 0 };
  let origin, idp;
  const figma = createServer((req, res) => {
    const u = new URL(req.url, origin);
    const signedIn = cookies(req).sess === 'ok';
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(body); };
    if (u.pathname.startsWith('/files')) return signedIn ? send(200, page('Recents – Figma', '<h1>Recents</h1>')) : send(302, '', { location: '/login' });
    if (u.pathname === '/login') {
      if (signedIn) return send(302, '', { location: '/files/recents-and-sharing' });
      return send(200, page('Login | Figma', `
        <input type="email" name="email" id="email" placeholder="Email">
        <input type="password" id="pw" placeholder="Password">
        <button id="login">Log in</button>
        <button id="ssob">Log in with single sign-on</button>`, `
        document.getElementById('ssob').onclick = () => { document.getElementById('pw').remove(); document.getElementById('login').textContent = 'Continue'; window.__sso = true; };
        document.getElementById('login').onclick = () => {
          const email = document.getElementById('email').value;
          if (window.__sso) location.href = ${JSON.stringify(idp)} + '/authorize?email=' + encodeURIComponent(email) + '&return=' + encodeURIComponent(location.origin + '/sso/callback');
          else if (email && document.getElementById('pw')?.value === 'pw') location.href = '/password/callback';
        };`));
    }
    if (u.pathname === '/password/callback' || u.pathname === '/sso/callback') {
      if (u.pathname === '/sso/callback' && u.searchParams.get('code') !== 'good') return send(403, page('Login | Figma', 'SSO failed'));
      stats.signins++;
      return send(302, '', { location: '/files/recents-and-sharing', 'set-cookie': 'sess=ok; Path=/; Max-Age=86400' });
    }
    const m = u.pathname.match(/^\/design\/([A-Za-z0-9]+)/);
    if (m) {
      const key = m[1];
      if (!signedIn || key === 'NotFoundKey00') return send(404, page('Figma', '<h2>Hmm, we couldn\'t find that one</h2><p>This Design file may have been deleted, moved, or made unavailable.</p>'));
      if (key === 'NoAccessKey00') return send(200, page('Figma', '<h2>You need access</h2><button>Request access</button>'));
      if (key === 'NeverLoads000') return send(200, page(`${name} – Figma`, '<p>Loading…</p>'));
      let html = EDITOR(name);
      if (hideMainMenu) html = html.replace('aria-label="Main menu"', 'aria-label="Menu"');
      return send(200, html);
    }
    const d = u.pathname.match(/^\/download\/([A-Za-z0-9]+)/);
    if (d && signedIn) {
      stats.downloads++;
      const body = d[1] === 'BrokenKey0000' ? Buffer.from('<html>error</html>') : fig;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}.fig"` });
      return res.end(body);
    }
    send(404, page('Figma', 'not found'));
  });
  const provider = createServer((req, res) => {
    const u = new URL(req.url, idp);
    if (u.pathname === '/authorize') {
      stats.ssoEmails.push(u.searchParams.get('email'));
      const back = `${u.searchParams.get('return')}?code=good`;
      if (sso === 'silent') { res.writeHead(302, { location: back }); return res.end(); } // the device signs in by itself
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(page('Sign in to your account', sso === 'click' ? `<button id="ok" onclick="location.href='${back}'">Sign in</button>` : '<p>Pick an account</p>'));
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => figma.listen(0, '127.0.0.1', r));
  await new Promise(r => provider.listen(0, 'localhost', r));
  origin = `http://127.0.0.1:${figma.address().port}`;
  idp = `http://localhost:${provider.address().port}`;
  return { origin, idp, stats, close: () => Promise.all([new Promise(r => figma.close(r)), new Promise(r => provider.close(r))]) };
}
