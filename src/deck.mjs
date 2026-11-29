// Minimal deck over openfig-core's parser (the interface the renderer and FigDoc need).
import { parseFig, parseFigBinary, nodeId } from 'openfig-core';

export class Deck {
  /** @param {Uint8Array} bytes  a .fig file (ZIP) or a raw canvas.fig (fig-kiwi) */
  static fromBytes(bytes) {
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    return new Deck(isZip ? parseFig(bytes) : parseFigBinary(bytes));
  }
  constructor(doc) {
    this.message = doc.message;
    this.schema = doc.schema;
    this.nodeMap = doc.nodeMap;
    this.childrenMap = doc.childrenMap;
    this.images = doc.images || new Map();
    this.deckMeta = doc.meta || null;
    this.thumbnail = doc.thumbnail || null;
  }
  getNode(id) { return this.nodeMap.get(id); }
  getChildren(id) { return this.childrenMap.get(id) || []; }
  /** Image bytes by SHA-1 hex hash (as referenced by IMAGE paints). */
  readImage(hash) { const b = this.images.get(hash) || this.images.get(`images/${hash}`); return b ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : null; }
  hasImage(hash) { return this.images.has(hash) || this.images.has(`images/${hash}`); }
  /** User-facing pages, in document order. */
  getPages() {
    return this.message.nodeChanges
      .filter(n => n.type === 'CANVAS' && n.phase !== 'REMOVED' && !n.internalOnly && n.name !== 'Internal Only Canvas')
      .sort((a, b) => (a.parentIndex?.position ?? '').localeCompare(b.parentIndex?.position ?? ''));
  }
}
export { nodeId };
