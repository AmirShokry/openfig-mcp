# Changelog

## 0.4.5

### Fixed
- **Memory use of verification**: the pixel comparison added in 0.4.4 (a 3×3 blur, the page behind a
  transparent frame) kept five more copies of the screen in memory: verifying a 1920×8014 page peaked at
  1.5 GB, against 0.9 GB in 0.4.3. The blur now runs three rows at a time and the images are reused: the
  same check peaks at about 0.9 GB, with the same report and images.
- **Memory kept after rendering**: the PNG renderer (resvg, WebAssembly) kept the memory of its largest
  render for as long as the server ran (about 350 MB after one full-page `get_frame` or verification).
  It now runs in a worker thread that ends when rendering stops, which gives that memory back: a server
  that has built and verified pages goes back to the size of the files it has open.
- **Very large frames**: a frame above 16 million pixels (a board of screens laid side by side) is
  compared scaled down. At 1:1, one of 18920×6349 took 6 GB and a minute, and Chrome could not capture an
  image that wide. Positions, styles and texts are still compared exactly; the report gives the scale.

Agents tested on full designs (hover overlays beside the screen, a header whose menus are variants, three
widths, a 1920×8014 page) built and verified the frame and stopped there. They missed what the design
keeps outside the frame, and called a check "matched" after tagging a few sections. This release finds the
states switched inside components, asks the agent to search the file for the rest of the screen, and
verifies the result in the page the code is on, naming the CSS rule behind each style that differs.

### Added
- **Searching the file for the rest of the screen**: the instructions ask the agent to look for the same
  screen at other widths or in other states (frames named like it) and for the parts drawn next to it on
  the canvas, and to build what belongs. `list_frames` gives every frame's position (`@x,y`) and number of
  prototype links, and lists groups and instances placed on the canvas too. `get_outline` shows each
  layer's prototype links.
- **States switched from inside a component**: a click on a layer inside an instance that changes the
  whole component's variant (a "Product" dropdown inside the header that switches the header to "Product
  Active") is now found. Before, only interactions on the component itself were. The summary gives each
  state's trigger ids and the target variant's id, to `get_frame` for the state's layout.
- **The CSS rule behind each style that differs**: `verify_implementation`'s style table has a "set by"
  column with the rule the browser applied (`a { color: rgb(170, 59, 255) }` — `global.css:2`, inherited
  from `:root { letter-spacing: 0.18px }` — `src/index.css:1`, the element's style attribute, the
  browser's default). A global rule, a reset, a new project's starter CSS or a library's class overriding
  the new code shows by name and file, also for CSS a dev server injects (Vite) or a CSS-in-JS library
  adds.
- **How much a check covered**: `verify_implementation` says how many of the layers it could check were
  tagged (`Checked: 95 of the 99 layers`: texts, sections, painted boxes) and lists the untagged ones. Its
  result is "matches the design" only when everything checkable was checked. A wrapper with the same box as
  its tagged parent or child counts as checked.
- **Where the pixels differ**: the differing regions, largest first, each named after the layer it is in.
- **Sticky and fixed layers are checked by scrolling**: `verify_implementation` scrolls the page and reports a
  layer Figma keeps in place (a sticky header, a fixed chat button) that scrolls away on the page. The
  usual cause, a wrapper with `overflow: hidden` above a `position: sticky` header, didn't show in any
  other check: the page looked right until it was scrolled.
- **Missing fonts in verification**: the fonts the page can't draw are named. Pixel differences inside
  texts drawn in a fallback font are counted apart, wherever the page draws them (a wider fallback's
  overflow included), and don't fail the check.
- **Agent skill** `implement-figma-design` for GitHub Copilot, Claude Code and other agents that read skills:
  `npx openfig-mcp install-skill [dir] [--claude | --agents]`. It carries the workflow where the editor
  doesn't pass the server's instructions to the model.
- **Sample prompts** in `docs/prompts/`: a screen, a prototype flow, and checking and finishing an existing
  implementation.
- **What each instance changes** compared with its component. The summary's "Components used" lists, per
  component, the changes its uses make and in how many of them (`Icon: stroke 6/6`, `Avatar: hidden 7/7`,
  `Label: text 4/5`). A change most uses make is a prop of the component; a one-off belongs to that use.
  spec.json gives each instance's changes with their values (`component.changes`: `Icon: stroke → #a6a6a6`).
  Override records that only repeat the component's value aren't counted.
- **`--max-files <n>`** (or `OPENFIG_MCP_MAX_FILES`): how many parsed `.fig` files stay in memory, the least
  recently used one dropped first. Default 4. Before, every file opened stayed parsed for the life of the
  server, and a parsed file can take a few hundred MB (100–400 MB measured on community files).

### Changed
- **Verification in the page the code is on**: the instructions, the skill, the prompt and the tool
  descriptions tell the agent to verify the page its code was added to or changed on, as the app renders
  it (global styles, layout, providers), not a copy of the screen, a test page or a component rendered
  alone. A global rule, a UI library or a parent component can override the new code, and only the real
  page shows it.
- **`get_preview_harness` gives general instructions** for any framework or language: render the whole page
  the screen is on, the way the app renders it, with only the login, backend and data mocked (the app's
  entry started at the route with mocks loaded first, its dev server with a mock layer, or the stack's
  preview tooling), plus the harness contract, a free port and the call to make. Before, it generated a
  React harness (Vite or esbuild) that rendered the one component on its own, without the page around it.
- **A text's style is checked where it is drawn**: when a tagged text's characters are drawn by elements
  inside it (a link, a span), their computed style is compared. A global `a` or `span` rule recoloring
  the text was missed before; the tagged element's own style counts only where it draws text itself.
- **Figma links**: the instructions tell the agent to pass a link to the tools as it is, and never to open
  or fetch it (the page needs a login and the words in a URL say nothing about the design). An id the file
  doesn't have now says which file was searched, which Figma file the link is to, and what to do: pass the
  frame's name if the user gave one, or ask for the right `.fig` or a fresh local copy.
- **Instructions, tool descriptions and the `implement_frame` prompt** follow one loop:
  1. read the frame and search the file for the rest of the screen;
  2. build every part (a large frame section by section);
  3. tag every text, section and painted box;
  4. verify the frame, then each state, overlay and width, in the page the code is on;
  5. do the final check, clean up and call `finish_verification`.

  The tool descriptions carry the essentials too, for clients that don't show server instructions.
- **Large frames**: when the HTML doesn't fit in the response, `get_frame` no longer inlines a collapsed
  copy of it (a poor thing to build from). It lists the sections to `get_frame` one by one instead. A
  wrapper that holds most of the frame is opened up into its children.
- **Verification viewport**: overlays, sections and component states are checked in a window as wide as
  the screen they belong to (the screen that opens the overlay, or one that uses the component, also
  through other components). When the part is on several screens, the one holding the elements the call
  names (selector, steps) is used: a state inside the mobile side menu is checked in a mobile window. The
  height is a real window's (up to 800px, or the state's own height for a
  full-width menu or modal), so `100vh` and fixed elements behave as in a browser. Before, the window was
  the size of the part (the page scrolled sideways). For a component, it was the size of its component set.
- **Component states checked on an instance** show that instance with the state's variant, the way Figma
  changes an instance's variant. Before, a card's hover state was compared with the component's
  placeholder content ("Item Name", "$3700"): missing texts and half the pixels different, which nothing
  could fix. Now:
  - the instance keeps its own texts, images, swapped icons and component property values, also those set
    by an outer instance (a button inside a card);
  - an override is kept only where both variants agree, as in Figma: a white label whose hover variant is
    purple turns purple;
  - Figma's auto layout is run again: a hover that makes the label smaller and the gap wider re-centers
    the icon and the label, and a button that hugs its label shrinks with it. The layout engine
    reproduces Figma's stored layout for every layer of the instances in the three test files (19,632 of
    19,662 layers in all files tried, the others older layouts Figma kept);
  - a header grows to its open menu's height.
- A text drawn by the same element as its box (a button's label) is now explained in the untagged list:
  wrap it in a `<span>` to tag it.
- **Pixel comparison** is made after a light blur, so image resampling and anti-aliasing don't count as
  differences (a perfect reproduction of a photo-heavy frame went from 1.9% differing to 0.01%). Where
  the design is transparent (an overlay), it is laid over what the page shows behind it.

### Fixed
- **Letter spacing in percent** was rounded to two decimals of an em (10.5% → `0.11em`): 0.3px too wide per
  letter on a 64px heading. It keeps four decimals now (`0.105em`).
- **An auto-layout frame with no right or bottom padding set** got its left or top padding there instead,
  in the CSS and the summary. Figma's own layout of such frames leaves nothing at that end: 41 elements of
  a product-list frame were up to 21px off (now 135 of 135 in place).
- **Output folders named after a node id** (`outDir: "export/43:448"`) failed on Windows (a colon isn't
  allowed in a file name); the colon is replaced.
- **Scroll-to links whose target was deleted** said "scrolls to undefined"; they now say the link has no
  target.
- **Gradients that change colour and alpha together** (e.g. #333 fading to transparent black) now look as
  they do in Figma. Figma blends colour and alpha separately; CSS gradients blend them premultiplied, which
  drew the middle up to 13 levels per channel off. Such a stretch now gets extra stops sampled the way Figma
  blends. Gradients where only the colour or only the alpha changes are unchanged.
- **Figma links to a layer inside an instance** (`node-id=I11-11510%3B7758-12316`, what "Copy link to
  selection" gives for such a layer) are understood, as are `I11-11510;7758-12316` and `1%3A23`.

## 0.4.3

### Removed
- **Link mode** (beta, 0.4.1–0.4.2): the server no longer takes a Figma link. It drove Figma's web app in
  a browser window, which Figma's Acceptable Use Policy doesn't allow (programmatic access other than
  through Figma's APIs). Removed with it: the `fetch`, `login` and `logout` commands, the
  `reload_figma_link` tool and `OPENFIG_MCP_FIGMA_URL`, `OPENFIG_MCP_SSO_EMAIL`, `OPENFIG_MCP_BROWSER`.
  Save the file with File > Save local copy in Figma and give the server the `.fig`. Profiles left by
  link mode in `~/.openfig-mcp/browser-profile/` can be deleted.

### Changed
- Agent instructions and the `implement_frame` prompt end with a **final check** of every element against
  the design, from what the browser computes (global CSS, resets and UI-library defaults included): gaps
  and padding, sizes, every text's font, size, weight, line height, letter spacing, color, case,
  decoration, lines and truncation, fills, strokes per side, shadows and blurs, icons, every state (hover,
  pressed, focus, disabled, selected, visited…), every click and navigation, overflow and scrolling, and
  the page's errors.

### Fixed
- Previews and verification drew a layer's stored copy of its fill instead of its fill style: avatars whose
  photo is a per-instance style showed the component's photo (the same face repeated).
- Verification reported every divider line as 2px off: a line's image is as thick as its stroke, and is
  now compared by its center line and length.
- A linked text style is the source of truth over the layer's copy of its fields: a button label whose
  layer still said "Bold" (its style, and Figma's own layout, are Regular) was exported and verified as 700.
- Relative line heights (140%, 1.4) are exported in whole pixels, as Figma lays them out (16px at 140% is
  22px, not 22.4): multi-line text no longer drifts a few px. Verification compares them too (it skipped
  unitless line heights).
- Verification no longer reports texts that lie outside the frame (clipped away in Figma) as missing, and
  reads an empty field's placeholder (its text and color) as the text Figma draws there.
- A shadow on a frame without a fill, whose content covers it (a clipped page frame), keeps its spread: it
  is a `box-shadow` (with the effect style's token) instead of a `drop-shadow`, which can't spread.
- An interactive component that is transparent at rest but paints a box in another state (an icon button
  with a hover background) is exported as a box around its icon, not one flattened image: its padding,
  radius and state background have an element.
- A plain frame around one plain shape (a colour swatch) is drawn with CSS like the bare shapes beside it,
  not as an SVG.
- Verification with `selector` measures and captures content that spills out of the element (a menu
  below its trigger) when that is what matches the frame's size.
- Verifying a component variant (e.g. its hover state) on an instance of that component matches the
  variant's layers to the instance's ids by name (it compared nothing).

### Added
- Verification separates text measuring from layout errors: hug-width texts that the browser measures up
  to 2px differently from Figma, and the boxes beside / around them that differ only horizontally by no
  more than that, are listed apart ("expected with real fonts") and don't block a match.
- Divider lines carry their stroke in `data-stroke` (weight, style, color, and where the stroke sits on
  the line); a top-level section entirely outside a clipping frame is marked as not visible; a row whose
  content overflows a space-between frame, and padding larger than its frame, carry a note saying what
  the CSS reproduces.
- `verify_implementation` lists page problems (console errors, failed requests, broken images, sideways
  scrolling), and writes the complete lists of differences to `report.md` (the response shows the largest).
- "Components used" in `get_frame` gives each component's id, and `get_component` notes when several
  components share a name.

## 0.4.2

### Added
- `openfig-mcp logout [browser]`: forget link mode's Figma sign-in by deleting its browser profile (all,
  or one browser's); refused while a link-mode window is using it.
- **`get_outline`**: a compact outline of a frame's layer tree, one line per layer (id, type, name, size
  and position in the frame, auto layout, component, variant and property values, icons, text). `depth`
  limits nesting.
- `verify_implementation` **`steps`**: click, hover, fill, press, check… before comparing, to reach the
  state a frame shows (a toggle on, a star filled, a menu open).
- `spec.json`: for text whose box is wider than the text, `textInk` (the text's own width and line
  widths, from Figma's glyph layout).
- The icons inside each component instance are listed by name (summary "Components used" and
  `spec.json`), also when the component has no Icon property; an icon button exported whole shows its
  icon property (`Icon Button (X)`).
- Agent instructions: when the project already has theme keys (Tailwind theme, CSS variables, a theme
  object, token files), map the design's tokens to the keys with the same value instead of adding new
  ones, and report the keys added.

### Changed
- `get_outline` runs only the conversion (no variant states, fonts, assets or second pass over the layers):
  about 20× faster on a large screen.
- Removed the `pinTextBoxes` option (`getFrame`, `Converter`); `textSizing: 'exact' | 'fluid'` is the one
  setting for it.
- `<button>` is chosen by what an element does and looks like, not by its name: a small element holding
  only a short label and/or icons becomes a button when it has a click interaction or hover / pressed /
  focus states (a "Like" toggle, an unnamed "Component 47" with a hover state), or when its component is
  called "button". A large or image-holding element ("CTA banner") stays a `<div>`, and nothing inside a
  button becomes a button (no `<button>` inside `<button>`).
- Icons listed per component are icon-sized SVG exports named by their component (no dividers, wide logos,
  "Vector"/"Frame 12" layers or the component itself), and an icon button's label adds only its icon-swap
  property values (`Icon Button (X)`), not text properties.
- Small controls are no longer flattened into one SVG: a frame that paints something itself (a round arrow
  button, a checkbox, an icon button with a background), an auto-layout row of icons, or a group of a
  filled shape behind a logo (a social button) stays a box with its icons inside as SVGs, like Figma's own
  code, so its background, border and icon can be styled separately (hover, pressed, checked, disabled).
  Icons themselves, including components drawn as a circle plus a glyph, are still one SVG.

### Fixed
- Divider lines didn't draw: an upright zero-height (or zero-width) line was exported as an `<img>` 0px
  tall whose SVG didn't contain the stroke. The image now has room for the stroke, with negative margins
  so the layout is unchanged.
- A frame exported as an SVG `<img>` kept its auto-layout CSS; its padding made the image larger than the
  frame (a 32px button became 40px wide).
- Padding larger than the frame (e.g. a desktop frame's padding kept on a mobile copy) grew the box and
  pushed the content off-screen. It now shrinks to fit, and the content sits where Figma puts it.
- Links in part of a text (an email, "Terms") were dropped. They are now `<a href>`.
- A stroke with per-side weights could come out as `outline: 0px` while the preview (and Figma) drew
  it: side weights bound to variables now take the variable's value, and sides stored as 0 for a
  stroke Figma draws take the uniform weight. HTML, preview and verification read the weights the same
  way.

## 0.4.1

### Added (beta)
- **Link mode**: give the server a Figma link instead of a `.fig` (`"args": ["-y", "openfig-mcp",
  "https://www.figma.com/design/<key>/<name>"]`, or `OPENFIG_MCP_FIGMA_URL`). At every start it fetches a
  fresh copy by itself: its own browser window (Edge first on Windows, then Chrome, Brave, Vivaldi,
  Chromium, or Chrome for Testing downloaded once) opens the file and runs Main menu > File > Save local
  copy, and the `.fig` is checked and cached under `<temp>/openfig-mcp/figma-links/<key>/`. No Figma
  API, token or browser extension.
- **Sign-in handling**: the window's profile keeps the Figma session. When signed out it signs in by
  itself with single sign-on using the work email (`whoami /upn` on Windows, or `OPENFIG_MCP_SSO_EMAIL`):
  on managed work PCs (Microsoft Entra, Okta FastPass) the identity provider completes it without a
  prompt. Otherwise the window asks for a one-time sign-in; `npx openfig-mcp login` does it up front.
  Works with SSO-only accounts (`/email_only`, any identity provider).
- Every failure stops with a clear message for the agent to pass on: invalid or unsupported link
  (FigJam, Slides, Community page), link and `.fig` files mixed, not signed in, file not found or no
  access, copying disabled by the owner, broken download, editor or download timeouts. `reload_figma_link`
  fetches again; `npx openfig-mcp fetch <link>` and every CLI command accept a link.
- Beta: Save local copy is driven through Figma's English interface ("Main menu", "File", "Save local
  copy…", with the Actions search as a fallback); a change in Figma's UI shows up as a clear error.

### Added
- **`read_more`**: a response longer than the budget is no longer cut off silently. The full text is
  saved under `<temp>/openfig-mcp/responses/`, the response ends with how much was shown and a cursor,
  and `read_more` returns the next part until the end. Nothing is kept in memory, so cursors survive a
  server restart.
- **`get_preview_harness`**: a blueprint for previewing a screen that sits behind a login or needs a
  backend. A worked React example (with the project's Vite config, or esbuild without Vite) renders the
  one component at the frame's size with mock providers, props and network answers; the frame id, size,
  port and paths are filled in. The agent extends it or adapts it to any framework or language, as long
  as it meets the harness contract (lives in `.openfig-harness/`, one foreground command, screen tagged
  with the frame id and sized like the frame, mocks instead of login and backend).
- **`finish_verification`**: the last step before the work is marked complete. Stops the servers started
  for verification and reports any `data-figma-id` (and similar) attributes or comments mentioning Figma
  left in the files the agent changed (the agent passes its list). It reports only; the agent removes
  what it added.
- **`verify_implementation` `command`**: pass the command that serves the page (e.g. `npm run dev`); the
  tool starts it once, reuses it for every verification and stops it with its whole process tree.

### Changed
- Default response budget raised from 40,000 to **100,000 characters** (about 25k tokens).
- Agent instructions and the `implement_frame` prompt: don't start dev or preview servers in background
  terminals; don't write comments that mention Figma; keep a list of the files created or edited and
  remove the verification attributes, Figma comments and the preview harness before marking the work
  complete.

### Fixed
- Background tasks piling up in the client: dev and preview servers started for verification are reused
  and always stopped, and the MCP server now exits when its parent process dies (on Windows, killing
  only the `npx` wrapper left it running), stopping everything it started.

## 0.4.0

- `verify_implementation` compares each tagged element's computed style with Figma's (radius,
  background, border, shadow, opacity, text style) to catch UI-library defaults overriding the design.
- Agent guidance to override UI-library defaults in the project's own code and report each override.
- Fixed: colors bound to variables were drawn too transparent in previews; verification used a swapped
  variant's stale corner radius.

## 0.3.2

- Fixed: hover/disabled icon colors dropped from state diffs when the icon was swapped; layers switched
  off in the component itself listed in state diffs; truncated text drawn without its ellipsis in
  previews.

## 0.3.1

- Fixed: empty icons with a negative margin in the HTML; `search_nodes` missing text set through
  overrides; hidden layers in state diffs; Google Fonts links for fonts that aren't on Google Fonts.

## 0.3.0

- Exact export: renderer driven by Figma's stored geometry, component property fixes, layout within
  0.1px of Figma, the design's own fonts, and `verify_implementation`.

## 0.2.0

- Configurable response size; the VS Code example uses the portable `mcpServers` format.

## 0.1.x

- First releases.
