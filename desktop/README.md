# CodeBun Desktop

The agentic IDE: CodeBun's coordinator in a window. A Bun host owns the coordinator and starts the
native interface, a GPUI app in Rust (`native/`, see its README), one process per window. The
[release workflow](../.github/workflows/release.yml) builds on native Linux, macOS and Windows runners.

```
desktop/
  src/host/native.ts        the app: single-instance activation, one host + `codebun-ui` per window
  src/host/windows/native-window.ts a window: starts `codebun-ui` and speaks `native-link.ts` with it
  src/host/host.ts          owns the Coordinators (the open conversation and the ones still
                           working behind it); snapshot + transcript deltas out, commands in
  src/host/bridge.ts        the MCP bridge native agents start (`bridge.js` in the bundle)
  src/host/windows/notifications.ts system notifications on Linux (`notify-send` with click-to-focus)
  src/host/workspace/terminals.ts     pseudo-terminals (shell panel, official login commands)
  src/host/services/remote.ts        opt-in LAN server for the phone page
  src/contracts/protocol.ts   THE CONTRACT: Snapshot, TranscriptDelta, Commands, Events
  src/remote-page/            the phone page only (`remote.html`, React + HeroUI, built by Vite)
  native/                  the interface (Rust, GPUI)
  scripts/bundle.ts        builds the app folder in build/CodeBun
  tests/host.test.ts       host behaviour with fake adapters
```

The core lives one level up in `../src` (`domain`, `application`, `adapters/engines`, `adapters/workspace`, `adapters/storage`, `adapters/mcp`,
`i18n`). The interface holds no agent state: it renders the last
`Snapshot`, keeps transcript rows from `TranscriptDelta`s and asks for changes through `Commands`.

## GitHub accounts

CodeBun uses the accounts signed in to the GitHub CLI, which must support `gh auth status --json hosts` and `gh auth token --user`. In **Manage spaces**, choose a space and open **GitHub account…**, or click **GitHub** or the displayed login in the Git panel. From the Git panel the dialog has two tabs: the project's space and the project folder. A folder follows its space until you pick an account, the system settings or no pull requests for it. Saving writes only the tabs you changed.

**Connect another account** runs `gh auth login` in a terminal. When it ends, CodeBun makes the previously active CLI account active again, so projects on system settings keep their account. Picking an account fills the commit author with its name and public email, or its GitHub `noreply` address. The dialog asks GitHub for the name, email and avatar of each signed-in account when it opens.

Each Git panel request uses the folder override, the project's current space, then system settings. CodeBun stores the login and options. The GitHub CLI manages the credentials. PR requests verify the selected login and stop if it is unavailable, and the dialog marks that account as unavailable until you reconnect it. Switching spaces never runs `gh auth switch` or writes Git configuration. Removing a space or project removes its choices.

- Optional name and email apply to Git authorship. Leave both blank to keep the existing Git identity.
- HTTPS uses a credential helper scoped to github.com. SSH keys, other hosts and credentials embedded in remote URLs remain under the system's configuration.
- The local sessions option applies Git authorship and the HTTPS helper to newly started local agent processes and interactive terminals. Restart existing sessions to adopt changes. A separate opt-in exposes the selected account’s `GH_TOKEN` to those processes and their children, including shell commands and tools they launch. Only enable this for trusted projects. Without it, direct `gh` commands in those sessions use their existing authentication. Isolated executors manage their own authentication. Processes can still use the machine's existing credentials. Space preferences do not provide a security sandbox.

## Optional desktop opening count

The first ready window offers **Count once**. Clicking sends an empty HTTPS POST to the [opening counter](analytics/worker.ts). Closing or ignoring the notice sends nothing. The host offers it once per launch across all windows. It saves no choice, identifier, timestamp or retry queue and removes the old analytics consent preference. The local Dashboard operates independently.

The [D1 table](analytics/schema.sql) holds one UTC date and a count of accepted openings per day. Multiple launches can contribute to the same total. The endpoint is public, so the totals are estimates and cannot measure distinct installations. Cloudflare receives network metadata. The Worker uses the connection address for rate limiting only, does not write it to D1 and does not forward requests to Google. Worker observability is disabled in [the configuration](analytics/wrangler.jsonc).

The default endpoint is `https://codebun-desktop-analytics.brunomenesessousa-5d8.workers.dev/open`. Set `CODEBUN_ANALYTICS_URL` to another HTTPS endpoint or `off` to disable the prompt. Set the environment variable when running `bun run desktop:build` or `bun run desktop`. The bundled desktop uses the selection made at build time.

Run these commands from `desktop/analytics` with the D1 database bound as `ANALYTICS`. To deploy your own counter, create the database with `bunx wrangler d1 create codebun-desktop-analytics` and set its database ID in the configuration before deployment.

```sh
bunx wrangler d1 execute codebun-desktop-analytics --remote --file schema.sql
bunx wrangler deploy
bunx wrangler d1 execute codebun-desktop-analytics --remote --command "SELECT day, openings FROM daily_openings ORDER BY day DESC LIMIT 30"
```

## Running

```sh
bun install
bun run start                   # the app from the sources, with the last build of native/ (root: bun run desktop)
native/scripts/build.sh         # debug build of the interface; `release` for the optimized one
bun test && bun run typecheck
```

- `CODEBUN_WORKSPACE=/path` opens that folder or `.code-workspace` instead of the remembered one.
- `CODEBUN_STATE_DIR=/tmp/somewhere` keeps a run away from the real database
  (`~/.local/state/codebun/codebun.db`, the one the installed app uses). **Always set it when testing.**
- `CODEBUN_UI_BIN=<binary>` runs another `codebun-ui` than the one `native.ts` finds (installed, then
  `native/.out/codebun-ui-release`, then the debug build).

Opening a folder (Ctrl+Shift+O) opens that folder as a project. A launch from inside a Git project
on Linux opens the repository root. A `.code-workspace` file opened with Ctrl+O, dragged onto the
window or passed to `cbun` is imported once: its folders become the folders of a project, and later
edits to the file do not change that project. The explorer shows all the folders of the project.
Quick Open, text search in the command palette and chat file mentions span the available folders.
F2 selects the working directory for operations such as Git and new terminals. **Edit project…**
lists the folders of a project, adds a local folder and removes one; the main folder of a project
opened from a folder and the last folder of any project stay. A folder that contains or is inside
another folder of the project is refused. CodeBun keeps the folder list on this machine.

A project keeps its identity when its main folder is moved or renamed: the Sessions sidebar marks
it as not found, and **Locate folder…** points it at the folder's new place with its sessions,
groups and extra folders. A new project opened at the old path is a different project.

The session menu is the same in the Sessions sidebar and on the Sessions page: rename, star, move
to a group, move to another project, snooze (one hour, until tomorrow, one week or with no end),
archive and delete. It also works on sessions of projects that are not open. A session that sits
inactive for the time chosen in **Settings → Appearance → Archive inactive sessions** (30 days by default)
is archived by itself; starred, snoozed and running sessions, and those waiting for an answer,
stay. Opening an archived session brings it back.

## Building and installing

See the [download table](../docs/reference.md#desktop-app) for the archive and launcher on each system.
`bun run desktop:build` packages the current OS and architecture. With a prebuilt release UI, pass
`--ui=<executable>` and `--out=<package-directory>` to `bun desktop/scripts/bundle.ts`; use a
directory ending in `.app` on macOS. The following commands build and install on Linux from the repository root:

```sh
bun run desktop:build           # interface in release, host bundles and phone page → desktop/build/CodeBun
bun desktop/scripts/bundle.ts --ui=desktop/native/.out/codebun-ui-release   # reuse an interface already built
bun run desktop:install         # install desktop/build/CodeBun for the current user
bun desktop/scripts/install.ts --prefix=/tmp/somewhere   # same, somewhere else
bun desktop/scripts/install.ts --uninstall               # remove it (takes --prefix too)
bun run desktop:rpm             # an RPM of desktop/build/CodeBun
bun desktop/scripts/package-rpm.ts --spec-only --out=/tmp/rpm   # stage files and SPECS/codebun.spec without rpmbuild
```

The build is assembled beside `build/CodeBun` and replaces it
only at the end, so a failed build leaves the previous one. Install from a terminal, not from a
CodeBun session: the installer replaces the app folder that session runs from.

```
build/CodeBun/
  bin/bun                                   the Bun that ran the build
  Resources/version.json                    name, identifier, version, channel
  Resources/app/bun/native.js               the host, beside bridge.js, storage-worker.js, ssh-*.js and pdf-data/
  Resources/app/native/codebun-ui, assets/  the interface
  Resources/app/remote/remote.html, assets/ the phone page
```

Run `cbun` from a terminal to open the current folder in CodeBun, or pass a folder or
`.code-workspace` path, such as `cbun "My Project"`. The shell stays available while the app runs.
The user installer puts `cbun` in `~/.local/bin` and the RPM puts it in `/usr/bin`.

`scripts/install.ts` copies the app folder to `~/.local/share/codebun/desktop` (the old one steps aside
and is removed only after the new one is in place), the brand icons to
`~/.local/share/icons/hicolor/<size>/apps/codebun.png` and writes
`~/.local/share/applications/codebun.desktop` with `StartupWMClass=CodeBun`, the class the entry
script gives the native window (`CODEBUN_UI_APP_ID`). It registers `.code-workspace` MIME metadata.
The `codebun` entry script runs `bin/bun Resources/app/bun/native.js` and passes a file or folder
argument as `CODEBUN_WORKSPACE`. Uninstalling never touches the state directory.

On Linux and macOS, launches in the same session, release channel and state directory hand off their
workspace to the running app through a private Unix socket and exit once the window exists.
Windows starts a separate host per launch. Its MCP clients connect through a randomly named Windows
pipe and authenticate with the token issued to each agent. The in-app New window action uses the same
host directly. Each window is its own `codebun-ui` process
with its own Host, sessions and terminals; closing a window releases them, and the host exits after
the last one. Native agents and their tools are child processes (`codebun-mcp` is the coordination
bridge), so a monitor showing only `codebun-host` does not show the memory of the whole tree.

For a read-only sample of a running instance, without opening another app or accessing its state:

```sh
ps -eo pid,ppid,comm,rss # find that instance's codebun-host PID; RSS is in KiB
bun scripts/processes.ts <host-pid>
```

The JSON lists PIDs, parents, names, RSS and PSS in bytes for that root and its descendants,
including native agents/tools. It never prints command lines, which can contain control tokens.
`rss.sumBytes` counts shared pages in each process; `pss.sumBytes` apportions them. These are
samples taken over an interval, not atomic measurements or the size of the JS heap. Missing or
inaccessible values are `null`, with `measuredProcesses` and `complete` describing each sum.

`scripts/package-rpm.ts` packages `build/CodeBun` as a binary RPM: the app in `/opt/codebun`, the
`/usr/bin/codebun` and `/usr/bin/cbun` launchers, `/usr/share/applications/codebun.desktop`, the
hicolor icons and the AppStream file `/usr/share/metainfo/dev.codebun.desktop.metainfo.xml` so GNOME
Software lists the package, then `rpmbuild -bb` on the generated `SPECS/codebun.spec`. Without
`rpmbuild` it fails with a clear message (`sudo dnf install rpm-build`); `--spec-only` stages the
layout and writes the `.spec` file without it.

The app's name and identifier are in `scripts/bundle.ts`. The installer's icons come from
`../assets/brand/png`, generated with every other raster of the brand by `bun scripts/brand.ts` at
the repository root from the SVG masters in `../assets/brand`.

## Agent connections and features

Native agents (Codex, Claude Code, Antigravity, Cursor) are plugins described by a manifest in
`../src/adapters/engines/manifest.ts`. `AgentConnections` (`../src/application/agent-connections.ts`) wraps each adapter in a gate: a
plugin the user has not connected is only queried for its version and sign-in status, and is never
started, given work or offered for delegation. The connection is a
preference (`engine-connected:<id>`); the app starts with none connected and asks the user to connect what is
installed. Nothing is probed (the CLI's version and sign-in, rtk) until a screen shows it: the
welcome's connect step, the Agents view and the RTK extension ask with `pluginsRefresh`,
and only from then on does a session or language switch ask again. Adding a built-in agent takes a
manifest, an adapter and an entry in `engines`. [ACP Registry agents](../docs/extending.md#agents-from-the-acp-registry) use the shared ACP adapter and join the connection list at runtime.

**Agent updates.** Asked without a screen: when the app opens, the host asks the npm
registry whether the connected agents' CLIs are behind (`availableUpdates` in
`../src/adapters/updates/updates.ts`: Claude Code and Codex; Antigravity and Cursor have no way to be asked
short of running their own `update`). What is behind shows as a chip at the right of the status bar
(`Snapshot.updates`) and in one toast; choosing an agent there, or "Update agents" in the palette
(every connected agent, the only way for Antigravity and Cursor), runs the official updater
(`agentUpdate`), refused while that agent is working. The same check refreshes the connected agents'
model lists and, once a day, the [public model data](../docs/model-profiles.md#public-data)
(`HostOptions.publicModels`). `CODEBUN_NO_UPDATE=1` turns all of it off, and
tests never have it (`HostOptions.updates`). Beside the chip, the reload button loads the interface
again (`reloadWindow`): the main process, its sessions and its terminals keep running; it is refused
while a file has unsaved edits.

Feature plugins keep their host service and manifest in `src/features/`
([`src/features/README.md`](src/features/README.md) says how to write one); their screens, panel tabs and
commands are drawn by the native interface. The Extensions screen lists them under "Features".

## Sessions in the background

`/btw <question>` opens a read-only side conversation while the principal keeps working. The
quiet **Ask on the side** button above the composer does the same during a running turn. Its
answers stream in the chat's side panel; follow-up questions stay there, outside the principal's
transcript and queue. **Bring into conversation** adds a removable quote to the composer and
never sends it. The panel uses the same attendant session slot as a call, the principal's
agent and its cheapest advertised fast model from verified profiles, falling back to the call's
fast-model selection when no profile is available; its model picker only lists
models available to this conversation. Changing models keeps the short side history. Closing
the panel or leaving the conversation ends that session. Calls and side questions exclude one
another, with the reason shown on their controls. No local voice download is needed for `/btw`.

Side questions use `SessionOptions.readOnly` as well as Plan mode. Their CodeBun MCP tools are
limited to `get_context`, `search_history` and `list_agents`; delegation, messaging and handoffs
are refused at the control socket too. Native sessions receive fresh conversation context on
every question, and no imported workspace MCP servers or browser/codegraph helpers.

Opening another session, or another workspace, does not stop a conversation that is working. The
host leaves it running behind the new one, with its native agent, its delegates and its own MCP
control socket, when a turn is running, a delegate is active, an agent waits for an answer or a
queue is going; an idle conversation is closed, since it resumes from the store. At most ten work
in the background (each holds a native agent in memory); beyond that the request is refused with a
message. One that has nothing left to do closes by itself, and the person gets a toast when
that happens or when it starts waiting for an answer.

The interface learns about them from `Snapshot.background` and `SessionSummary.running` / `waiting`;
`sessionOpen` goes back to one, also across workspaces, and it is the same coordinator that comes
back to the screen, not a second one on the same conversation. Quitting closes all of them.

**Folders and copies.** Sessions of a workspace can be put in folders (one level).
Deleting a folder returns its sessions to "without folder" and never deletes one. `sessionDuplicate`
is a derivation from the last message (`createDerivedConversation(..., copy = true)`): the copy gets
the whole text history as a context attachment, a new native session, the title "… (copy)" and the
original's folder. The list groups by folder (default once one exists), project, agent or date; the
text filter applies inside the groups, and sessions working in the background behave the same.

**Manage with AI** in version control sends a free-form request or a scoped action (review,
prepare a commit, resolve conflicts) to a native conversation for the selected repository, with the
existing agent settings and permissions. A session link indicates that work was dispatched; its
conversation contains the outcome.

## Session analysis

"Analyze session" (the sessions list's row menu and the chat header's ⋯ menu) opens a report in a
dialog. The first three parts are deterministic and come from the stored
rows, tasks and events of one conversation, by the pure module `../src/adapters/insights/analyze.ts`: a
timeline by phase (planning, editing, running commands, waiting for the person, delegating), the
numbers (duration, turns, tokens and cost per agent and model, each delegate and its outcome, and a
side-by-side comparison per agent when delegates ran on two or more) and the problems found by rule
(a tool failing repeatedly on the same thing, a test that failed and passed again or still fails,
a permission or question that kept the person waiting a minute or more, cancelled or failed
tasks), each with the transcript row it comes from. A permission wait also paints the timeline as
waiting. The fourth part, the agent's reading, runs only when the person clicks "Generate
reading": `Coordinator.readOnlyTurn` opens a new read-only session on the fastest model of the open
conversation's agent, and `../src/adapters/insights/reading.ts` validates its JSON (kind, size XS to XL, one
impact per problem, the request rewritten) before anything is shown; text is rendered as plain text.

`src/host/services/insights.ts` keeps the result in the preference `insights:<conversation id>`
(`insightsLoad`, `insightsAnalyze`, `insightsRead`); analyzing again replaces it and drops an old
reading, since that described older data. Tool telemetry expires after 30 days, but the report reads
the transcript's activity rows, which stay.

## System notifications

When the window is unfocused (the interface reports `$focus` to its host, `src/host/windows/native-window.ts`), `Host`
sends a desktop notification when the principal's turn ends, a delegated task reaches a terminal state
(`completed`, `failed`, `cancelled`), or an agent stops to ask a question (`Permission`), both in the
open conversation and in conversations working in the background. Notifications are never sent while
the window is focused. On Linux, `src/host/windows/notifications.ts` spawns `notify-send` with a default action
(`--action=default=CodeBun`) and desktop entry hint so clicking the notification brings the window
back (`$activate`). The switch in Settings → Appearance (`notifications` command, stored in the store
preference `desktop:notifications`) turns them on or off.

## Settings while the principal connects

The Mode picker switches between Goal, Plan and Auto in the same conversation. A mode-only change
does not read the model catalogue or open a native connection: it saves the choice and applies it
when the next message is sent. It interrupts a running principal and pauses an active Goal, while
keeping the transcript and model settings. Picking the current mode leaves the turn running.

`configure` is accepted while a switch is opening (`Snapshot.switching`). The choices merge into
`switchTarget` and are applied together, in one more switch, as soon as the current one ends: the
person picks the model and then the effort without waiting in between. Only messages wait:
`submit` is refused, and comes back to the composer, until nothing is pending. A choice the new
session refuses is reported when it is applied.

## Files outside the workspace

The file commands reach the workspace folders and below. `filePick` (the native file dialog) adds
single files to that: what the person chose there stays readable and writable, across sessions and
restarts (the last 200, in the preference `desktop:granted-files`). Its neighbours do not.

## RTK

[RTK](https://www.rtk-ai.app/) is a command-line proxy that compacts what `git`, tests, searches
and builds print before it reaches a model. CodeBun uses the `rtk` on `PATH`, or installs the RTK OSS
release into `<state>/rtk` and adds that folder to `PATH` for agent sessions only. When it is installed, every agent CodeBun starts uses
it by default (`../src/adapters/rtk`), for the session only: Claude Code through an in-process `PreToolUse`
hook that hands its Bash commands to `rtk hook claude`; Codex, Antigravity and Cursor through one
paragraph added to the instructions CodeBun already gives them. Nothing is added for an agent the
person already configured (it would be said twice), nor when rtk is missing or the switch in
the RTK extension (Extensions) is off (preference `rtk`). The person's own agent configuration is only read. Writing it
is the "Configure" button: the official `rtk init` for that agent, in a terminal of kind `setup`
that stays open so the output can be read; it needs RTK on the user's `PATH`, because the hooks call
`rtk` by name. The interface reads `Snapshot.rtk`.

## Native agents

A native agent has subagents of its own (Claude Code's Agent tool, Codex's collaborative agents).
The adapters report them as `subagent` events and the coordinator keeps them per actor
(`Snapshot.nativeAgents`): the orchestrator shows them under their owner, read-only, and they do
not count against the agent limit. A conversation with one still running counts as working, so it
is kept in the background like any other.

Managed delegates have a persistent display name. `spawn_agent` accepts `name`; missing names get a
stable friendly fallback. Messages keep the sender separately from the actor receiving them, and
record the author's model and effort when known; the compact identity is `name · model · effort`.
A message without those fields does not borrow the current principal's configuration. Avatars are
local illustrations selected deterministically by agent id.

A question from an agent (Claude's AskUserQuestion, Codex's request for input, an MCP elicitation)
is a `Permission` with `questions`. The interface opens it as a dialog; "Answer later" leaves it as
a card in the chat. Tool approvals stay cards. The Claude adapter passes `canUseTool` for this:
without a permission prompter a headless Claude Code does not offer AskUserQuestion at all.

## Agent limit

`Coordinator.setLimits({ maxActors, maxDepth })` changes the limits at runtime and saves them. The
simultaneous-agents stepper is on the Orchestrator and in the palette; the delegation depth is on
the Orchestrator screen. `CODEBUN_MAX_AGENTS` / `CODEBUN_MAX_DEPTH` are only the defaults until the
user picks a value.

`/best-of-n <engine[:model]>,<engine[:model]>,... <task>` and the "Compare models" dialog in the
orchestrator (`taskCompare` command, or `spawn_agent` with a shared `group` parameter) dispatch the
same editing prompt to multiple models in isolated worktrees, respecting `maxActors`. The
comparison board shows each participant's state, duration, tokens, cost, changed files/lines and
test summary, opens its diff, and incorporates only the chosen winner (`chooseComparisonTask` /
`apply_changes`), marking the remaining participants in the group as `discarded`.

## Languages

The desktop, CLI and remote page support Portuguese, English, Spanish, French and German. The host reads
the saved `locale` preference before checking `LC_ALL`, `LC_MESSAGES` and `LANG`. Regional tags
select their base language. Unsupported languages fall back to English. Change the interface
language from the welcome screen, Appearance settings or the command palette. The choice applies
to all windows. Spoken language has a separate setting.

The host and CLI use the typed catalogs in `../src/i18n`. Native views call
`pick(locale, "Sessões", "Sessions")`. The English text indexes the Spanish, French and German entries in
`native/src/design/i18n/`. Add translations there when adding or changing native labels. Keep
placeholders and command identifiers intact. The remote page loads its selected dictionary
from `src/remote-page/i18n/` on demand. Older extension manifests can supply just Portuguese
and English. New manifests can also include `es`, `de` and `fr`.

## Interface rules

- The interface is `native/` (GPUI). Its theme, fonts and icons are in `native/src/design/theme.rs` and
  `native/assets/`; see `native/README.md` for building, screenshots and memory.
- Closing never drops unsaved files silently: the interface asks before it closes a window; signals
  (`SIGTERM`, `SIGINT`) quit without asking.
- Font families and sizes are the person's choice (Settings → Appearance).
- Honour reduced motion and keyboard use everywhere; every icon-only button needs a label.

## Contributing themes

Add the theme ID and its definition to [the shared theme catalog](src/contracts/themes.ts). Use
an existing light or dark theme as a starting point for interface, syntax and terminal colors.
A theme with `builtin: false` appears in Extensions. Built-in themes appear in Appearance.
Update the catalog expectations in [the desktop theme tests](tests/themes.test.ts) and run the
shared [contrast and palette tests](src/contracts/themes.test.ts).

The native terminal reads the ANSI colors, background, foreground, cursor and selection colors
from `terminal` when supplied. Missing colors use the interface palette. The phone page reads
the interface colors from the same catalog.

Activating a theme from Extensions updates the workspace selection when the workspace already
has an override. Otherwise it updates the global selection. Appearance lets you choose the
scope explicitly.

## Tests without desktop windows

Screenshots and measurements of the native interface (`native/scripts/shot.sh`, `pss.sh`,
`session.py`) run in a private virtual display started by `scripts/virtual_display.py`, never on the
person's desktop: a private D-Bus session without service autoactivation, a temporary
`XDG_RUNTIME_DIR` (mode 0700) and no inherited `DISPLAY`, `WAYLAND_DISPLAY` or session-bus overrides.
It needs either **Xvfb** or **mutter with headless support**; `CODEBUN_VIRTUAL_DISPLAY=xvfb|mutter`
requires one. A missing backend prints `SKIP: ...` and exits **77**.

```sh
python3 tests/virtual-display.test.py       # bootstrap regressions, fake services, no GTK
bun test tests/virtual-display.test.ts
```

## Screens, project tools and remote access

Screens, shortcuts, the Terminal/Commands/Containers panel, project actions, version control and the
phone connection are described in the [interface reference](../docs/interface.md). The phone page is
in [`src/remote-page/`](src/remote-page/README.md); `bun run remote:build` builds it and
`scripts/bundle.ts` copies it into the app folder.

## Shared memory

Settings → Memory lists notes for the active project or for all projects. Create a short note,
read or edit its details, or delete it after confirmation. A stale editor is refused: refresh
before retrying. The native agents keep their own memories unchanged.

Project notes live in `.codebun/memory/`: `MEMORY.md` has one line per note (date, source session
and note filename), and each UUID-named Markdown file has a JSON metadata comment and a readable
body. User notes live in `memory/` beside `codebun.db` in the CodeBun state directory.

Every native session receives up to 12,000 bytes of each index, marked and quoted as untrusted
reference context; bodies are read through the `remember`, `recall` and `forget` MCP tools.
`remember({summary, body?, scope?: "project" | "user", root_id?})` saves a note;
`recall({query?, scope?, root_id?})` searches summary and body (at most 50 results) and records
last use; `forget({id, scope?, root_id?})` deletes it. Plan sessions cannot remember or forget.
Secrets resembling keys/tokens are refused. Note bodies are limited to 16,000 bytes and each
scope to 500 notes; memory paths and files cannot be symbolic links.

"Consolidate daily" is off until enabled per scope. The host keeps its timer
(`src/host/services/memory.ts`), resumes it when the app opens and does no work after the app quits. It uses
the fast route (`quick` / `fast`) with the configured agent as fallback, in an isolated read-only
session with no CodeBun MCP bridge and no approved tool calls. It proposes only merges and
removals; the host validates the entire proposal before writing and rejects stale results.
Removal requires at least 90 days without creation, edits or use. Proposals are limited to
128,000 bytes; larger memory collections remain available for manual editing. A failure is
retried the next day. Merged notes retain the first source's identity/session; the checkpoint
keeps every original note. "Undo consolidation" restores the last checkpoint only while the
notes still match its result, preventing later edits from being overwritten.
