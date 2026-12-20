# Implement a screen, complete

Use it for one screen or page: a landing page, a dashboard, a settings screen. It gets the screen built
with everything the design keeps outside the frame: component states, menus, search fields, overlays and
modals, the other widths, and parts drawn beside it. Each part is verified on its own.

## The prompt

Replace the parts in `<…>`:

```text
Implement the "<frame name, id or Figma link>" frame from <design.fig> <as … / in …>.

Build the whole screen as the design defines it, not only the layers inside the frame: everything get_frame's summary lists (the states of its components — hover, menus, search, toggles — and the overlays and modals it opens), and what you find when you search the file for the rest of the screen: the same screen at its other widths and anything drawn beside it that belongs to it. If the frame is large, build and verify it section by section.

Tag what you build with data-figma-id and verify it with verify_implementation in the page it is on, as the app renders it with its global styles: the frame first, then every state, overlay and width, until it reports a match. Then remove the tags and run finish_verification until it is clean.

Finish with a short report: what you built, what you left out and why, and anything that still differs from the design.
```

Examples of the first line:

- `Implement the "Home / Desktop" frame from design.fig as the home page of this React app (src/pages/Home.tsx).`
- `Implement the "MacBook Pro - 1" frame from design.fig as a static web page with HTML, CSS and JavaScript.`
- `Implement https://www.figma.com/design/AbC/Shop?node-id=87-27415 from designs/shop.fig in our Vue app.`

## Why each sentence is there

| Sentence | What it prevents |
|---|---|
| "the whole screen … not only the layers inside the frame" | building the default view and stopping: menus, search panels, hover cards and modals live outside the frame |
| "everything get_frame's summary lists" + the list | building the default view from the summary's layers and skipping its states and overlays; naming the kinds makes the agent look for each one |
| "search the file for the rest of the screen: the other widths and anything drawn beside it" | missing what no prototype link points to: only the agent can tell a dropdown drawn next to the screen from a color palette, or find "Home / Mobile" for "Home / Desktop" |
| "section by section" | building a long page from a collapsed outline and skipping the sections deep inside it |
| "Tag what you build" | a check that compares a handful of tagged sections and calls the page matched |
| "in the page it is on, as the app renders it with its global styles" | verifying a component rendered alone or a copy of the screen, where the app's global CSS, a UI library or a parent component that overrides the new code isn't there |
| "every state, overlay and width" | verifying the default view only |
| "remove the tags and run finish_verification" | tags, comments and dev servers left behind |
| "what you left out and why" | silent omissions: a screen that wasn't asked for is named instead of forgotten |
