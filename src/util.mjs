// Small shared helpers.
export const gid = g => (g ? `${g.sessionID}:${g.localID}` : null);
export const idOf = n => gid(n.guid);
export const r2 = x => Math.round(x * 100) / 100;
export const hex = h => Buffer.from(h).toString('hex');
export const slug = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const NULL_GUID = 4294967295;
export const log = (...a) => process.stderr.write(`[openfig-mcp] ${a.join(' ')}\n`);

const c255 = v => Math.round(Math.max(0, Math.min(1, v)) * 255);
/** Figma color {r,g,b,a} (0..1) -> CSS hex / rgba string. */
export function cssColor(c, opacity = 1) {
  if (!c) return 'transparent';
  const a = r2((c.a ?? 1) * opacity);
  const h = '#' + [c.r, c.g, c.b].map(v => c255(v).toString(16).padStart(2, '0')).join('');
  return a >= 1 ? h : `rgba(${c255(c.r)}, ${c255(c.g)}, ${c255(c.b)}, ${a})`;
}

const WEIGHTS = [
  [/thin|hairline/, 100], [/extra ?light|ultra ?light/, 200], [/light/, 300], [/semi ?bold|demi ?bold/, 600],
  [/extra ?bold|ultra ?bold/, 800], [/black|heavy/, 900], [/bold/, 700], [/medium/, 500], [/regular|normal|book|roman/, 400],
];
export function fontWeight(style) {
  const s = String(style || '').toLowerCase();
  for (const [re, w] of WEIGHTS) if (re.test(s)) return w;
  return 400;
}

/** Parse a Figma node reference: "1:23", "1-23", or a Figma URL containing node-id=1-23. */
export function parseNodeRef(ref) {
  if (!ref) return null;
  const s = String(ref).trim();
  const m = s.match(/node-id=(\d+)(?:-|:|%3A)(\d+)/i);
  if (m) return `${m[1]}:${m[2]}`;
  const m2 = s.match(/^([0-9]+)[:-]([0-9]+)$/);
  if (m2) return `${m2[1]}:${m2[2]}`;
  return null;
}

/** Sniff an image's extension from its first bytes. */
export function sniffExt(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'gif';
  if (buf[0] === 0x52 && buf[8] === 0x57) return 'webp';
  if (buf[0] === 0x3c) return 'svg';
  return 'bin';
}
