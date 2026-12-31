# Remote page

`src/remote-page/` is the page a browser opens to follow the app over the LAN. The app's own interface is
native (`native/src`, Rust/GPUI); nothing here draws it. React and Vite build this page into
`dist/remote.html` + `dist/assets`, and the host serves it (see "Build and serve").

The page shows a subset of what the native window shows (sessions, the conversation, the orchestrator
and usage), from the same snapshot and with the same rules. Its folders carry the names and the order
of the native layers (`native/src`), so a screen is found in the same place on both sides.

Phones open the conversation selected on the computer. The back button opens Sessions, and the
conversation menu opens Orchestrator or Usage. When the computer is on the welcome screen, the phone
shows Sessions. At 52 rem the conversation stays open beside a single panel. Short touch screens
under 30 rem tall keep the phone layout in landscape. At 76 rem the session list
and the Orchestrator or Usage fit beside it. The conversation stays mounted when resizing. The model picker
uses the host's catalogue for the selected agent and the existing `configure` command. See
[Phone access](../../../docs/interface.md#phone-access) for controls and shortcuts.

## Layers

Each folder imports only the ones above it in this list. `tests/architecture-guards.test.ts` at the
repository root fails when an import points the other way.

```
i18n/           dictionaries combine strings for Portuguese, English, Spanish, French and German.
                registry.ts loads each language on demand.
design/         tokens (index.css, tokens-reset.css), primitives (index.ts exports them), icons and icon packs,
                agents.ts + EngineMark.tsx (how an agent is named and drawn), appearance.ts (theme and icon pack of the host)
host/           the link with the Bun host:
  bridge.ts         the `Bridge` type: `call` for the remote commands, `on` for `snapshot` and `transcript`
  remote-bridge.ts  token from the URL fragment, polling `POST /api/remote`, connection state
  store.ts          snapshot, transcript and `call`, fed by the bridge
  snapshot-delta.ts merges a pushed snapshot delta
  task-status.ts · exclusive-action.ts   what a task row shows; one request at a time per action
shell/          app-chrome.tsx, workspace-layout.ts, viewport.ts (header, navigation, panels, connection banner, keyboard viewport)
conversation/   chat-thread.tsx, thread-search.tsx, message-actions.tsx, composer.tsx, model-picker.tsx, rich.tsx, pending-question.tsx, option-preview.tsx
screens/        sessions/, orchestrator/, usage/ — one folder per screen
root/           RemoteApp.tsx composes the page; remote.css, workspace.css and phone.css style the layout and controls under `.remote-client`
remote.html, remote.tsx   entry: registers the agent icons, boots the store, loads the locale, mounts RemoteApp
                          (or a retry screen when boot fails)
public/assets/  icon-licenses.txt
```

## What it shares with the native window

- **Agents**: `design/agents.ts` reads `plugins[].display` from the snapshot, the block each agent declares
  in `src/adapters/engines/manifest.ts`, with the rules of `native/src/design/agents.rs`: the name, a
  brand colour per scheme, an icon file, and whether the icon keeps its own colours. `EngineMark` draws
  it like `engine_mark` in `native/src/design/art.rs`. The page holds no list of agents; a new manifest
  appears here without a change in this folder.
- **Agent icons**: the files in `assets/providers` at the repository root, bundled by Vite. Each must be
  the same file as its copy in `native/assets/providers`; `tests/agent-manifest.test.ts` compares them.
- **Commands**: `call` is typed with `remoteCommands` (`src/contracts/remote.ts`), the list the host
  accepts from a phone. A command outside it does not compile.
- **Theme and icon pack**: `design/appearance.ts` applies the theme and the icon pack the snapshot names,
  from the catalog in `src/contracts/themes.ts`.
- **Icons**: `design/icon-sources.ts` lists the icons the page draws. `bun scripts/icons.ts` generates
  `design/icons.tsx`, `design/icon-packs/` and the Solar preview the native Extensions screen reads
  (`native/assets/icon-packs/solar-preview.json`).

## Build and serve

- `bun run remote:build` (from `desktop/`) clears `dist/remote.html` and `dist/assets`, then runs Vite
  (`vite.config.ts`: root `src/remote-page`, input `remote.html`, target `safari17`). `dist/` also holds
  other bundles, so Vite does not empty it.
- `scripts/bundle.ts` runs that build and copies `remote.html` and `assets/` into
  `Resources/app/remote` of the app folder. `src/host/native.ts` points the host at that folder when it
  has `remote.html`, and at `desktop/dist` otherwise (`bun run start`).
- `src/host/services/remote.ts` (`RemoteConnection`) serves it: opt-in, LAN-only (private peer addresses), random
  port. The page URL is `http://<address>:<port>/remote.html#token=<64 hex>`; the token sits in the
  fragment, so it never reaches a request line. The page moves it to `sessionStorage` and clears the
  fragment, then sends it as `Authorization: Bearer` on `POST /api/remote`. Only the commands in
  `remoteCommands` are accepted, and `src/host/commands/remote-dispatch.ts` runs them.
  The server answers just `/remote.html` and `/assets/*`.

## Rules

- **Strings**: each visible string has a key in `i18n/<area>.<locale>.json` for every supported locale. The typecheck
  compares keys with the Portuguese dictionary. Prefix keys with the area (`chat.send`). In components
  `const t = useT()`; outside React `import { t } from "../i18n"`. Placeholders: `"{count} na fila"` with
  `t(key, { count })`. A key no code reads fails `tests/remote-page-dictionary-use.test.ts`; a key built
  by a template is declared there.
- **Tokens**: Tailwind's default colours, font sizes, radii and shadows are removed; only the names in
  `design/index.css` exist (`bg-surface`, `text-muted`, `border-line`, `bg-error/10`), and in CSS
  `var(--color-surface)`. A theme replaces those colours, so do not write a colour, size or string inline.
- **Primitives**: use the ones `design/index.ts` exports. A HeroUI component they do not wrap needs its
  CSS file added to the imports at the top of `design/index.css`, so the page does not ship all of HeroUI.
- **Icons**: an icon the page draws is added to `design/icon-sources.ts` and generated with
  `bun scripts/icons.ts`.
- **Browser**: no Chrome-only CSS or JS; the build target is `safari17` (a phone browser).
- **State**: keep no agent state on the page; render the snapshot and ask through `call`.

## Tests

They run with the rest (`bun run test` in `desktop/`):

- beside the code: `design/*.test.ts`, `host/bridge.test.ts`, `conversation/rich.test.ts`,
  `screens/usage/format.test.ts`, `screens/sessions/session-filter.test.ts` (which sessions the list shows and in
  what order, the rule of the native sidebar);
- `tests/remote-page-host.test.ts` boots a host with fake agents behind the remote server and drives the
  page store and screens through the real link;
- `tests/remote-page-dictionary-use.test.ts`, `tests/i18n-lazy.test.ts`, `tests/store.test.ts`;
- the server and its command list: `tests/remote.test.ts`, `tests/project-remote-host.test.ts`.
