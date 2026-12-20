# Implement a prototype flow: a screen and the screens it leads to

Use it when the screen's links and overlays should lead somewhere real: a landing page and the category
page its cards open, a sign-up flow, a checkout. The [screen prompt](implement-screen.md) builds one screen
and wires its links to routes that may not exist yet. This one builds every screen the flow reaches.

## The prompt

```text
Implement the prototype flow that starts at "<frame name, id or Figma link>" in <design.fig> <as … / in …>: that screen and every screen its links and overlays lead to (get_frame's summary lists its links and overlays; get_prototype_flows shows the whole flow). <Stop at …, e.g. "Leave out the checkout screens".>

Build each screen completely, as the design defines it: everything its get_frame summary lists (the states of its components, the overlays and modals) and what you find when you search the file for the rest of it (the other widths, what is drawn beside it). Wire every link and overlay to the screen you built for it. Large screens: section by section.

Tag what you build with data-figma-id and verify each screen with verify_implementation in the page it is on, as the app renders it with its global styles: the frame, then every state, overlay and width, until it reports a match. Then remove the tags and run finish_verification until it is clean.

Finish with a short report: the screens you built and how they connect, what you left out and why, and anything that still differs from the design.
```

## Why it is separate

get_frame names the screens a frame leads to, and the agent builds only what the user asked for. Asking for
"the flow" is that request. The optional "Stop at …" sentence keeps a large prototype (dozens of
screens) to the part you want.
