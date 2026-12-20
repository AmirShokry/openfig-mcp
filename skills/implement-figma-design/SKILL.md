---
name: implement-figma-design
description: Implement a screen, page or component from a Figma design (.fig file or Figma link) with the openfig-mcp tools, complete — the component states, menus, overlays, modals and other screen widths drawn outside the frame included — and verified part by part against the file, in the page the code is on. Use when asked to implement, build, code or convert a Figma frame, screen, page, design or component, or given a figma.com link or a .fig file.
argument-hint: frame name, id or Figma link, and the stack (e.g. "Home / Desktop in React")
---

# Implement a Figma design with openfig-mcp

A Figma screen is more than its frame. Hover and click states are variants drawn elsewhere, menus and
search fields are other variants of the header, overlays and modals are frames placed beside the screen,
and the tablet and mobile versions are separate frames. They are easy to forget and are part of the work.
This is the order that gets all of it built and checked.

## 1. Find the frame and everything that belongs to it

- `list_frames` (or pass the user's frame name, id or figma.com link straight to the tools; don't open
  the link in a browser).
- `get_frame` the frame. Everything its summary lists is part of the job: the states of its components
  (hover, pressed, a menu opening, a search field, each with the variant's id), animations, sticky parts,
  the links and the overlays and modals it opens.
- Search the file for the rest of the screen:
  - the same screen at other widths or in other states: frames named like it (`list_frames` with a word
    of its name as `query`: "Home / Desktop" → "Home / Tablet", "Home / Mobile", "Home - Menu open");
  - parts drawn next to it on the canvas: a menu, a dropdown, a modal, a toast, a side panel, a
    component's states. `list_frames` gives every frame's position (`@x,y`); look at what sits near the
    frame with `get_outline` or `render_frame`.
  Build what belongs; leave out what doesn't (a color palette, notes, another screen) and say so at the
  end.
- Make it your plan: one item per state, overlay, width, part and section, in your todo list if you use
  one.

## 2. Build from the data

- Build from the summary and `spec.json` (exact boxes, auto-layout, gaps, padding, colors, typography,
  texts, component props). The HTML/CSS export is a reference, not code to paste. Never estimate values
  from an image.
- Reuse the exported assets (`assets/` icons, images, fonts) and `tokens.css`. Map tokens to the
  project's theme keys when it has a theme.
- **Large frame** (`get_frame` lists its sections to build one by one, or the HTML isn't inlined): work
  section by section — `get_frame` each section id, build it, verify it, then the next one.
- **States**: hover / pressed / focus in CSS with the transition's duration and easing. Click states (a
  menu opening, a tab, a toggle, a search field opening) in JavaScript: `get_frame` the variant id the
  summary gives for the state's layout and content. Overlays with their position, backdrop and animation.
  Animations (carousels), sticky / fixed parts. Wire every link and navigation, even to screens that are
  not built yet.
- **Other widths**: one responsive implementation that matches each width's frame.
- **Tag every element you build** with `data-figma-id="<id>"` (the ids in `spec.json`, the `data-id`
  values of the export): every text, every section, every box that paints something, each component
  instance (pass the id as a prop in reused components). Verification compares tagged elements.

## 3. Verify every part, in the page it is on

- Verify where your code lives: the page it was added to or changed on, rendered the way the app renders
  it, with the app's global styles (reset, base styles for body, links, buttons and headings, fonts,
  theme, the CSS framework's base, the UI library's CSS), its layout and its providers. Global rules, a
  parent component or a UI library can override what you wrote, and the elements around yours, tagged or
  not, shape their computed styles: only the real page shows that. Never verify a copy of the screen, a
  separate test page or a component rendered alone when the real page can be opened.
- `verify_implementation` with the frame id and that page: an `.html` file, or the dev server URL of the
  page's route plus `command`, e.g. `npm run dev` (the tool starts and stops the server; don't start one
  yourself). A component inside a page: verify it on that page with `selector` = its element.
- The page needs a login or a backend: `get_preview_harness` says how to render that whole page with only
  the login, backend and data mocked, in the project's own framework.
- Fix what it lists — off elements, styles (the "set by" column names the CSS rule the page's value comes
  from: a global rule, a reset, a library class), untagged layers, "where the pixels differ" — from the
  exact data, and verify again until it says **Result: matches the design**.
- Then verify each state, overlay, width and part:
  - a component state: `frame` = the variant id, `selector` = the component's element, `steps` that
    reach the state (`hover`, `click`, `focus`, `fill`, `press`…);
  - an overlay: `frame` = the overlay id, `steps` that open it;
  - another width, or a part drawn beside the frame: `frame` = that frame's id (the viewport follows the
    frame's size).
- Then the final check: every gap, padding, size, font (family, size, weight, line height, letter
  spacing, color), fill, border, radius, shadow, icon and state, compared in the browser on the real
  page (computed styles), not in the code.

## 4. Clean up and finish

- Keep a list of the files you create or edit.
- After the last verification: remove the `data-figma-id` tags and any comment that mentions Figma,
  delete `.openfig-harness/` if you made one.
- `finish_verification` with your file list. It stops the servers the tool started and reports
  leftovers. Fix each one and call it again until it's clean.
- Tell the user what you built (the frame, its states, overlays and the other widths and parts you
  found), what you left out and why, the UI-library defaults you overrode, and the missing fonts (with
  where to put them).

## Pitfalls that cause missed work

- Building only what is inside the frame: menus, search panels, mobile menus and modals live outside it.
- Skipping the search of the file: the other widths and the parts drawn beside a screen have no
  prototype link to them, so only your own search finds them.
- `get_prototype_flows` coming back empty doesn't mean there is no interactivity: states inside
  components are in the summary and in `get_component`.
- Tagging a few sections only: the verification then says "matches" about a fraction of the page. The
  report's "Checked: X of Y" line and the untagged list show how much was really checked.
- Verifying the default view only: hover states, open menus, overlays and the tablet and mobile widths
  each need their own verification.
- Verifying outside the real page: a component rendered alone, or a copy of the screen, has none of the
  global styles that override it in the app.
- Building a large page from a collapsed outline: get each section's own data first.
