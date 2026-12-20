# Complete and verify an existing implementation

Use it when a screen is already built (by hand, or by an earlier agent session that stopped early) and you
want what's missing found, built and checked against the design.

## The prompt

```text
Check the implementation of "<frame name, id or Figma link>" from <design.fig> (<where it is: files / route / how to run it>) against the design, and finish it.

Call get_frame for the frame and go through what its summary lists (the frame and its sections, the states of its components — hover, menus, search, toggles — and the overlays and modals), then search the file for the other widths and anything drawn beside it that belongs to it. For each one, find it in the code; build it if it is missing.

Tag the elements with data-figma-id and verify every part with verify_implementation in the page it is on, as the app renders it with its global styles: the frame, then each state, overlay and width. Fix what it reports until it says the design matches. Then remove the tags and run finish_verification until it is clean.

Finish with a short report: what was missing or different, what you fixed, and anything you left out and why.
```

## Why it works on code the agent didn't write

get_frame's summary and the search of the file give the list of what the screen should have, independent of the
code. The verification checks the running page, not the code: the computed styles there (with the CSS rule
behind each value that differs, so a global style overriding the screen shows by name), and the layers it
couldn't check (untagged). So gaps show up even in code the agent didn't write.
