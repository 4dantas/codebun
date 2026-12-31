# Features

A feature is a folder in `src/features/<id>/` with what the host needs: a manifest, the
messages it exchanges with its screen (`shared.ts`) and a service in the main process (`host.ts`).
The screen itself, with its tabs, status items and palette commands, is native Rust/GPUI in
`native/src/screens/`. Most screens reach their service through the `plugin` host command, which
creates the service on its first request. The whiteboard uses its dedicated `planWhiteboardDrawing`,
`readWhiteboardDrawing` and `saveWhiteboardDrawing` commands and the `whiteboardRequest` event. Every feature is compiled in.

```
src/features/
  api/              manifest.ts (pure data) · host.ts (HostContext, FeatureService, types) ·
                    mention-text.ts, repository-reader.ts (shared helpers of the host halves)
  registry.host.ts  the features the host knows: manifest, lazy import of the service
  kernel/services.ts       core: makes a service on the first request, drops it when idle
  hello/            the example (manifest, shared, host.ts + host.test.ts); not in the registry
  git/              repositories, status, diff, branches, commits, AI helpers (host.ts, ai.ts, mention.ts, host-i18n.ts)
  lsp/              language servers over stdio (host.ts, server-catalog.ts, client.ts); tests in `tests/lsp.test.ts` against `tests/lsp-server.ts`
  dashboard/        host.ts: the numbers behind the Dashboard
  tests/            test-runner service (the interface runs project scripts through Commands instead)
  computer-control/ when agents may use the screen, mouse and keyboard (host.ts); the control itself is in `src/host/computer-control`
  excalidraw/       whiteboard drawing service (host.ts, speech.ts)
```

Where each feature's screen lives:

| Feature | Native side (`desktop/native/src/`) |
|---|---|
| `git` | `screens/git/` (view), `screens/palette/commands.rs` (branch picker), `screens/files/` (blame and gutter marks) |
| `lsp` | `screens/lsp.rs` (Problems tab), `screens/settings/plugins.rs` (language servers), `screens/files/lsp.rs` (completions, hover, definition, format) |
| `dashboard` | `screens/dashboard/` |
| `excalidraw` | `screens/whiteboard/` (view and dock) |
| `hello` | `screens/hello.rs` (view, panel and Extensions settings), `screens/settings/plugins.rs` (Settings section) |

`screens/mod.rs` registers the native constructors for each feature. The shell, palette, panel
and Settings read presentation metadata from `Snapshot.featureManifests`. The native
[Extensions catalog](../../native/src/screens/extensions/catalog.rs) also reads those manifests
and uses `Snapshot.features` for each feature's enabled state.

Features that require an explicit installation set `requiresInstallation: true`
on their registry entry. Their services stay off until the user installs the extension.
The manifest flag `requiresEnabledFlag` controls how the native UI treats a missing snapshot entry.

## Writing one

1. In **`manifest.ts`**, use `defineFeature` with a unique `id` and a localized `name`.
   Add a localized `description`, an `icon` from the app's icon set and a `contributes` list
   for the surfaces listed in Extensions. Use `view` for a navigable shell view and give its
   search keywords, shortcut, menu placement and optional order there. Use `panel` for a visible panel tab,
   `settings` for a Settings section and `commands` for additional palette entries. Each command
   declares a localized title and group, an icon, keywords and an action. The `view` and
   `panel` actions open the surface registered under the manifest ID. Use `isHiddenFromCatalog`
   for internal services and `requiresEnabledFlag` for surfaces that require an explicit enabled flag.
2. **`shared.ts`**: the messages between the halves, as interfaces:

   ```ts
   export interface Requests { greet: { input: { name: string }; output: { text: string } } }
   export interface Notices { greeted: { count: number } }
   ```

3. **`host.ts`** (imports `../api/host` only): the service.

   ```ts
   const service: FeatureService<Requests, Notices> = (context) => ({
     handlers: { greet: ({ name }) => ({ text: `Hello, ${name}!` }) },
     dispose() {},
   });
   export default service;
   ```

   `HostContext` gives `root()`, `workspace()`, `locale()`, and `enabled()`. The preference
   operations `preference`, `setPreference`, and `comparePreference` use keys stored as
   `feature:<id>:<key>`. Services can use `readFile(path)` for workspace files and
   `worktreeTasks(path)`, `metrics(filter?)`, and `rtkSavings()` for host data.
   Other capabilities include `readOnlyTurn(prompt, instructions)`,
   `conversation.current()`, `.messages(limit)`, `.tasks()`, `.onChange(listener)`; `emit(name,
   payload)` to the view; `toast`; `exec(command, { cwd, timeoutMs, env })` in the workspace
   (output capped at 1 MB, killed at the timeout and when the service is dropped); `spawn(command,
   { cwd, env })` for a subprocess that stays (a server spoken to over stdio: `write`, `onData`,
   `onExit`, `kill`; killed when the service is dropped); `which(name)` (on PATH, in the
   workspace's `node_modules/.bin`, or an absolute path); `watch(path, listener)` for file changes
   under a workspace folder (paths relative to it, coalesced 100 ms); `hold()` or `keepAlive()` to keep the service
   while something of it is in use (returns the release). The service is made on the first
   request and dropped after five minutes without a request and without a live
   `watch`/`onChange`/`hold`/`keepAlive`, when the feature is turned off, when the conversation changes and at
   quit. Keep no state you cannot rebuild.
4. **Register** it in `registry.host.ts` with `{ manifest, service: () => import("./<id>/host") }`.
   Register native-only features with `{ manifest }`. The registry supplies the catalog entry
   and the feature ID used for the `feature:<id>` preference.
5. **The screen** lives in `native/src/screens/<id>/`. Add one entry to `feature_screens!` in
   `screens/mod.rs` with the feature ID and its view, panel and settings constructors. The shell
   uses the manifest's localized name and icon for views and settings. Panel tabs declare their
   own label and icon. A request goes through the model:

   ```rust
   self.model.read(cx).call("plugin", json!({ "id": "git", "name": "branch", "input": { "action": "switch", "name": name } }), cx)
   ```

   `{ id, name, input }` is the host command `plugin` (`src/contracts/protocol.ts`); `name` and `input`
   are typed by the feature's `shared.ts`, and the answer is the handler's output (a `Task` resolving to
   a JSON value or an error text). `screens/git/mod.rs` (`request`) is the model to follow.
   What the service `emit`s arrives as `ModelEvent::Other("plugin", { id, name, payload })`; a screen
   filters on `id` and `name`, as `on_plugin` in `screens/git/mod.rs` and `screens/lsp.rs` do.

The whiteboard's host service is bound through `registry.host.ts`. It uses injected operations
for current-session access, the session summary and the `whiteboardRequest` event. It recognises
a drawing command in a chat message or in call speech and plans the shapes in a read-only turn.

## Rules

- **Lazy.** A screen requests its data with `plugin` when it appears. The snapshot carries the
  catalog metadata and enabled flags.
- **Isolation**: a feature imports only `features/api` and its own folder; the host imports a feature
  only in `registry.host.ts`. The service imports nothing of the interface.
- **Agents keep their autonomy**: no feature adds an approval or a review step to their work.
  [Copiloto](../../../docs/computer-control.md) is the exception, because it uses the person's own screen, mouse and keyboard.
- **Text**: pt and en, minimal; an icon or a word, not both.
- **On and off**: the Extensions screen lists features under "Features"; off, the
  feature's screens leave the shell and its requests are refused (`featureEnable` command,
  `Snapshot.features`).

## Native agent work

Features use `context.background({ workspace, rootId, prompt, sessionId?, title?, instructions? })`
to start or continue native work without switching the visible chat. New conversations inherit the
caller's agent, model, effort and permission mode; resumed conversations keep their own settings.
The returned id acknowledges dispatch, not completion. The optional internal `completion` promise
reports the accepted turn's outcome. Persistent instructions are native context, not repeated user
messages. A digest per native session remembers delivery across host restarts; unchanged context
is not resent, while edits and removal are delivered on the next turn. Failed or cancelled turns
do not mark context as delivered.

Version control uses the same path for **Manage with AI**: a request is scoped to the selected
repository and opens a native conversation the user can follow. It does not bypass native agent
permissions or add a separate approval workflow. **Review changes** is the exception: it starts CodeBun's independent
review of the folder's uncommitted changes (`reviewStart`, see
[Independent review](../../../docs/reference.md#independent-review)) instead of a conversation, and its findings are listed above the tabs, as in a task's Review tab. Findings are advisory: nothing waits on them.
