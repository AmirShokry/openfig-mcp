// Decoding of Figma's precomputed geometry blobs (fill/stroke outlines, glyph outlines).
//
// Blob format: a stream of commands, each a 1-byte opcode followed by little-endian float32 pairs:
//   0 = close, 1 = moveTo(x,y), 2 = lineTo(x,y), 3 = quadTo(cx,cy,x,y), 4 = cubicTo(c1x,c1y,c2x,c2y,x,y)
// Shape geometry is in the node's local pixel space. Glyph outlines are in em units with y pointing up.

const fmt = n => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

/** Raw bytes of blob `index` in the decoded message. */
export function blobBytes(message, index) {
  const b = message?.blobs?.[index];
  if (!b) return null;
  return b.bytes instanceof Uint8Array ? b.bytes : b instanceof Uint8Array ? b : null;
}

/**
 * Decode a command blob to SVG path data, transforming every point with (x, y) => [x', y'].
 * Returns { d, bbox } or null.
 */
export function decodePath(bytes, map = (x, y) => [x, y]) {
  if (!bytes?.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = [];
  let o = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const pt = () => {
    const [x, y] = map(view.getFloat32(o, true), view.getFloat32(o + 4, true));
    o += 8;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    return `${fmt(x)} ${fmt(y)}`;
  };
  let open = false; // a close with no open subpath (glyph blobs start with one) is invalid SVG
  while (o < bytes.length) {
    const cmd = bytes[o++];
    if (cmd === 0) { if (open) parts.push('Z'); open = false; }
    else if (cmd === 1) { if (o + 8 > bytes.length) break; parts.push('M' + pt()); open = true; }
    else if (cmd === 2) { if (o + 8 > bytes.length) break; parts.push('L' + pt()); }
    else if (cmd === 3) { if (o + 16 > bytes.length) break; parts.push('Q' + pt() + ' ' + pt()); }
    else if (cmd === 4) { if (o + 24 > bytes.length) break; parts.push('C' + pt() + ' ' + pt() + ' ' + pt()); }
    else break; // unknown opcode: stop rather than emit garbage
  }
  if (!parts.length) return null;
  return { d: parts.join(''), bbox: { x: minX, y: minY, w: maxX - minX, h: maxY - minY } };
}

/** Path data for a geometry entry ({ commandsBlob, windingRule }) in node-local space. */
export function geometryPath(message, geo) {
  if (geo?.commandsBlob === undefined || geo.commandsBlob === null) return null;
  return decodePath(blobBytes(message, geo.commandsBlob));
}

/**
 * Path data for one glyph, placed in the text node's local space.
 * Glyph outlines are em-based with y up; Figma positions glyphs at their baseline origin.
 */
export function glyphPath(message, glyph) {
  if (glyph?.commandsBlob === undefined || glyph.commandsBlob === null) return null;
  const s = glyph.fontSize || 0;
  const { x: ox = 0, y: oy = 0 } = glyph.position || {};
  const r = glyph.rotation || 0;
  const cos = Math.cos(r), sin = Math.sin(r);
  return decodePath(blobBytes(message, glyph.commandsBlob), (x, y) => {
    const gx = x * s, gy = -y * s;
    return [ox + gx * cos - gy * sin, oy + gx * sin + gy * cos];
  });
}
