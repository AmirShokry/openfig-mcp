# Changelog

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
