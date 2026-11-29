// Use openfig-mcp as a library (no MCP client needed).
//   npm install openfig-mcp && node programmatic.mjs design.fig ["Frame name" | 12:345 | figma-url]
import { FigFile } from 'openfig-mcp';
import { writeFileSync } from 'fs';

const [file = 'design.fig', frameRef] = process.argv.slice(2);
const fig = await FigFile.open(file);

// 1. What's in the file?
const frames = fig.listFrames();
console.log(`${frames.length} frames; screens:`);
for (const f of frames.filter(f => f.kind === 'screen').slice(0, 10)) console.log(`  ${f.id}  ${f.name}  ${f.size}`);

// 2. Design tokens of the whole file (styles + variables)
writeFileSync('tokens.css', fig.tokens().css);

// 3. Pick a frame and export everything an LLM / developer needs
const target = frameRef || frames.find(f => f.kind === 'screen').id;
const r = await fig.getFrame(target, { outDir: `figma-export/${String(target).replace(/[^a-z0-9]+/gi, '-')}` });
console.log(r.summary);           // fonts, components, hover states, animations, links
console.log(r.meta.states);       // structured :hover / :active diffs
console.log(`HTML: ${r.fullHtml.length} chars, CSS: ${r.fullCss.length} chars → ${r.dir}`);

// 4. A picture of it
const { png } = await fig.render(target, { maxDim: 1200 });
writeFileSync('preview.png', png);
