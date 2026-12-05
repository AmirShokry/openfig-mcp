// Report the verification attributes (data-figma-id="…" and similar) and comments mentioning Figma left
// in the files the agent changed. Report only: the agent decides what to remove and edits the code itself.
import { readFileSync, statSync } from 'fs';
import { relative, resolve } from 'path';

const MAX_BYTES = 2_000_000;
// attributes: data-figma-id / data-figma-* / figma-id / data-node-id (any binding form), JS props named
// like them, and data-id holding a Figma id (copied from the export)
const ATTR = /data-figma|figma-id|figmaId|dataFigma|data-node-id|\bdata-id\s*=\s*["'{`]*I?\d+:\d+/;
// comments mentioning Figma: // …, /* … */, <!-- … -->, " * …" inside a block comment, # … (shell, Python, YAML)
const COMMENT = /(?:(?:^|[\s;,{}()>])(?:\/\/|#)|\/\*|<!--|^\s*\*\s)[^\n]*figma/i;

/**
 * Lines with verification attributes or Figma comments in `files` (paths relative to `base` or absolute).
 * @returns {{ checked: number, missing: string[], found: {file, line, text, kind}[] }}
 */
export function findVerificationLeftovers(files, { base = process.cwd() } = {}) {
  const found = [], missing = [];
  let checked = 0;
  for (const f of new Set(files)) {
    const file = resolve(base, f);
    let src;
    try { if (statSync(file).size > MAX_BYTES) continue; src = readFileSync(file, 'utf8'); } catch { missing.push(f); continue; }
    checked++;
    const rel = relative(base, file) || file;
    src.split('\n').forEach((l, i) => {
      const kind = ATTR.test(l) ? 'attribute' : COMMENT.test(l) ? 'comment' : null;
      if (kind) found.push({ file: rel, line: i + 1, text: l.trim().slice(0, 160), kind });
    });
  }
  return { checked, missing, found };
}

export function leftoversReport(r) {
  const L = [];
  if (r.missing.length) L.push(`Not found (skipped): ${r.missing.join(', ')}`, '');
  if (!r.found.length) {
    L.push(`No verification attributes (data-figma-id and similar) or comments mentioning Figma in the ${r.checked} file${r.checked === 1 ? '' : 's'} you changed.`);
    return L.join('\n');
  }
  L.push(`# ${r.found.length} line${r.found.length > 1 ? 's' : ''} with verification attributes or comments mentioning Figma`, '',
    'Nothing was changed. Remove the ones you added (data-figma-id tags are for verification only; comments shouldn\'t mention Figma), keep anything that was already in the code before your work, then call finish_verification again with the same files.', '');
  for (const f of r.found.slice(0, 100)) L.push(`- ${f.file}:${f.line}  [${f.kind}]  ${f.text}`);
  if (r.found.length > 100) L.push(`…and ${r.found.length - 100} more`);
  return L.join('\n');
}
