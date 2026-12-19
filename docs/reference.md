# CodeBun operational reference

Desktop workspace for native Codex, Claude Code, Google Antigravity and Cursor agents. CodeBun owns the conversation, context handoffs, mixed-agent tasks and reviewable worktrees; each engine keeps its native tools and execution loop.

## The `cb` command

Requires Git 2.40+ for editing delegates. Development requires Bun 1.4.3+; the compiled executable bundles its runtime.

```sh
bun install --frozen-lockfile
bun run build
bun run install:local
cb doctor --json
cb login codex
```

The interface is the desktop app below. `cb` is what a shell and the agents need beside it: `cb doctor` reports the installed agents and their sign-in, `cb login <codex|claude|antigravity|cursor>` runs the official login command, and `cb mcp-bridge` is the MCP bridge the agents are given.

The installer atomically replaces `~/.local/bin/cb`, retaining an existing binary as `cb.previous`. It does not modify shell profiles. Install elsewhere with `bun scripts/install.ts --prefix=/your/prefix`.

## Desktop app

CodeBun Desktop runs the coordinator in a window with a native GPUI interface in Rust and a Bun host. A tag matching `v*` starts the [release workflow](../.github/workflows/release.yml), which builds [desktop packages](releasing.md#desktop-validation) for Linux x64, macOS Apple Silicon and Windows x64. On Linux x64, [`install.sh`](../install.sh) installs the latest release:

```sh
curl -fsSL https://github.com/4dantas/codebun/raw/main/install.sh | sh
```

For a local Linux installation:

```sh
bun run desktop           # open the app from the sources (uses the last native build)
bun run desktop:build     # release build of the interface, the host and the phone page into the desktop build directory
bun run desktop:install   # install that build for your user
```

The installer copies the app to `~/.local/share/codebun/desktop`, the icons to `~/.local/share/icons/hicolor`, and a `codebun.desktop` menu entry to `~/.local/share/applications`. It also adds `cbun` to `~/.local/bin` to open the current folder in the desktop app. It takes `--prefix=/your/prefix` like the `cb` installer, and `--uninstall` removes the installed files. The app and `cb` share the state directory described in [State and recovery](#state-and-recovery) and its database; uninstalling the app leaves that state alone.

## Native agents

| Agent       | Integration                                          | Authentication                                     |
| ----------- | ---------------------------------------------------- | -------------------------------------------------- |
| Codex       | Installed `codex app-server` over stdio              | Native Codex login or configured API               |
| Claude Code | Official Agent SDK, using the installed `claude`     | Native Claude subscription login or configured API |
| Antigravity | Installed `agy acp`                                  | Native `agy` login                                 |
| Cursor      | Installed `cursor-agent acp`                         | Native `cursor-agent` login                        |

Existing vendor tools must be installed separately. CodeBun runs their unchanged installed executables and reuses the account already signed in there. Claude Code can use your own existing Claude subscription; an API key remains an optional native configuration. CodeBun does not change the configured billing method. The one credential it reads is Cursor's access token, used only to query Cursor's account usage. See [Claude Code authentication conditions](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) for the distinction between signing in to the native binary and offering a separate credential service.

If a native session requires login, CodeBun offers **Sign in** or **Not now**. Signing in opens a terminal in the app with the official login command; the conversation and its draft stay as they were. You can also use `/login [agent]` in the chat or `cb login <agent>` from the shell. These invoke `codex login`, `claude auth login`, `agy acp --login` or `cursor-agent login` directly. Browser authorization, codes, passwords and credential storage belong to the native CLI; they never become chat messages or CodeBun state.

A successful login reconnects the requested agent. CodeBun does not resend a previous chat message automatically. Delegates blocked before their first native turn can resume from the queue with their original worktree; an already dispatched operation follows the normal failure/reconciliation rules. Dismiss the prompt with Escape or **Not now** to continue editing the saved draft. Closing that terminal cancels the login.

Native session capabilities determine model selection, resume and exposed commands. If native resume is unavailable, CodeBun retains its own conversation and passes a fresh-session handoff. Native internal subagents retain their provider-specific lifecycle; CodeBun-managed tasks have a separate task tree.

## Chat commands

The screens and shortcuts are described in the [interface reference](interface.md) (Portuguese). Type `/` at the beginning of the composer to see commands; continue typing to filter.

Use `/help` for the complete command list. Useful commands:

```text
/agent codex|claude|antigravity|cursor
/login [codex|claude|antigravity|cursor]
/model [native-model-id]
/effort [native-effort]
/mode [goal|plan|auto]
/ultracode [on|off]
/usage [refresh]
/goal [status|pause|resume]
/workspace [path]
/sessions
/agents
/message TASK_ID message
/stop TASK_ID
/diff TASK_ID
/review TASK_ID
/skills
/plugins
/mcp
/mcp import /path/to/mcp.json
/native
/search text
/history [before-message-id]
```

Skills/packages stay at their original paths so relative resources keep working. Discovered files are labeled separately from resources reported by a connected native engine. `/native` only offers commands actually announced by the adapter. Arbitrary IDE extension hosts, debuggers and automatic hook conversion are outside this implementation.

MCP import reads `mcpServers` or VS Code `servers` JSONC by reference, supporting stdio and HTTP where the engine supports it. `${workspaceFolder}`, `${workspaceFolder:name}` and `${env:NAME}` resolve at connection time. IDE command/input variables and a different server cwd are rejected with an actionable error. Only source paths are persisted, not resolved secrets. Native MCP configurations are preserved and CodeBun adds its coordination server per session.

## Modes and native reasoning controls

Use the Mode selector beside the composer or `/mode goal`, `/mode plan`, `/mode auto` to switch within the same conversation. Selecting a mode saves it without requiring a native connection or model catalogue; the next message connects in that mode. A change interrupts the current principal turn, preserves conversation history and model settings, and pauses an active Goal. Selecting the current mode leaves a running turn alone.

**Goal** keeps the first task as a persistent objective and continues native turns until the current principal records `update_goal` with `complete` or `blocked` and concrete evidence. A normal chat answer does not finish the objective. Completion is refused while a CodeBun delegate is queued, active or unresolved. The principal remains responsible for verifying the output and reviewing or incorporating delegated changes; evidence is a report from that principal, not an independent proof of correctness.

With automatic delegation enabled in the Orchestrator, the Goal principal delegates independent work and reviews when useful, subject to the configured agent limits. With automatic delegation disabled, the Goal principal delegates only on explicit request.

Stop or `/goal pause` pauses the objective. An execution error, missing login, process restart or principal switch also leaves it paused. Inspect any uncertain work with `/reconcile`; `/goal resume` explicitly continues the same objective without automatically replaying an earlier action. `/goal status` shows its state, turn count and evidence. A new task after completion starts a new objective.

**Plan** instructs the agent to analyze and plan without executing changes, and refuses CodeBun editing delegation and incorporation. **Auto** runs one requested task.

All modes start principals and delegates with native permission bypass: Codex uses `never` approvals and `danger-full-access`, Claude uses `bypassPermissions`, Antigravity uses `--dangerously-skip-permissions`, and Cursor's permission requests are approved. Tool approvals and empty MCP consent forms are accepted automatically. Questions requiring task information remain interactive. Plan is a workflow instruction, not a filesystem sandbox; operating-system and managed provider restrictions still apply.

Model and Effort choices come from the active native catalogue. A provider without reported effort levels displays that limitation. **Ultracode** requests the highest supported native effort and enables native thinking where advertised. It is separate from the saved Effort setting: disabling Ultracode returns to that choice. Moving to an incompatible model clears incompatible settings; changing provider does not copy another provider's effort values. Settings are saved with the conversation and apply to its principal session.

## Account usage

`/usage` or the Usage screen queries the connected agents concurrently, showing each result as it arrives. It does not switch the principal, send a model task or change the conversation. Results include native quota windows, remaining percentages or credits and reset times only when supplied by the provider. A login requirement, unsupported endpoint or failed query is reported separately for each agent; absent data is not displayed as zero. Provider account limits differ from the token/cost information reported by a particular session, and refreshing does not alter authentication or billing.

Codex uses App Server account rate limits. Claude uses the installed SDK's experimental usage query where available. Antigravity uses its native `/usage` command and accepts quota data only when the CLI confirms zero inference turns. Cursor is queried at its account dashboard API with the token of the native login.

## Delegation and changes

Agents receive a CodeBun MCP bridge with `spawn_agent`, `list_agents`, `send_message`, `wait_agent`, `interrupt_agent`, `get_context`, `search_history`, `review_changes` and `apply_changes`. `spawn_agent` accepts an optional `model` and `effort` for the delegate (validated by its engine when the session opens, and ignored when the task lands on a different pinned engine) and a `timeout_ms`; past the limit the task is cancelled like a user interruption, its error states the limit, and existing edits stay in the worktree. The current principal alone can access `get_goal` and `update_goal`; a delegate or superseded principal cannot finish the conversation's objective. The attendant of a call (the desktop app's second, read-only session beside the principal) is listed only `get_context`, `search_history`, `list_agents`, `spawn_agent` (analysis only), `wait_agent`, `interrupt_agent` and its own `ask_principal`, which puts a request in the principal's queue like a typed message and tells the attendant how that turn ended; the control socket refuses it anything else.

Default limits are four CodeBun-managed actors including the principal, with nesting depth two. Change the agent limit in the Orchestrator; the choice is saved and applies at once. `CODEBUN_MAX_AGENTS` and `CODEBUN_MAX_DEPTH` set the defaults until then. Native internal descendants are not counted as universally managed processes.

Fresh tasks receive the assigned prompt and native project instructions, not parent chat. Their shared context/history APIs are scoped to their own material. Queued messages are delivered at supported turn boundaries. A principal can switch engines while CodeBun delegates continue on their original engines.

Each editing task targets one Git repository and receives a detached worktree containing a snapshot of tracked modifications and nonignored new files. Ignored files are not copied automatically; an executable `.codebun/worktree-setup` in the repository runs once inside the new worktree (with `CODEBUN_ORIGIN_ROOT` and `CODEBUN_WORKTREE` in its environment) to install dependencies or link ignored directories, and a nonzero exit fails the task before dispatch with the script's last lines. A folder can also declare [project actions](interface.md#ações-de-projeto) in `.codebun/actions.json`. The original index and user branch are not staged, reset or stashed. Snapshots use private Git objects/refs, and native worktree execution uses the same permission bypass as the principal. Claude uses `projectConfigRoot`; Codex origin settings are passed as session overrides, and missing project instruction files are supplied with their original scope.

The current principal must read `review_changes` before `apply_changes` for the exact result revision. Incorporation performs a three-way merge against the current user state, checks destination files, keeps the real index intact and journals recoverable file backups. Conflicts leave both inputs available. Separate repositories have separate outcomes.

### Independent review

When an editing delegate finishes with a non-empty diff, CodeBun starts a review (`src/application/review.ts`): a fresh read-only delegate (`task: "review"`, Plan permissions, none of the parent's chat), on another connected agent than the author's when there is one, counted against the agent limit like any delegate. "Review what delegates deliver" in the Orchestrator turns it off (on by default). The desktop Source control screen's "Review changes" starts the same review over a folder's uncommitted changes, untracked files included. The prompt carries the diff (80,000 characters at most), the author's report and `REVIEW.md` from the project root, else `.codebun/REVIEW.md`: priorities, conventions and areas to ignore.

The reviewer must answer JSON (`{"findings":[{severity: bug | warning | security, file, line?, title, explanation}]}`); the host validates every field and keeps only relative paths inside the repository. Any other reply becomes one text finding, so nothing is lost silently. Findings live on the reviewing task's `review` (`of` the reviewed task id, or `local` with its folder) and are `open` (needs you), `fixing`, `fixed` or `invalid`. "Fix" sends the finding to its author: the delegate while it still takes messages, the principal otherwise; "Invalidate" dismisses it. Reviewing again passes the open findings' ids to the reviewer: what it no longer reports becomes `fixed`, an invalidated finding stays invalid, and an out-of-format reply changes nothing. `review_changes` includes the open findings of the newest review and `reviewing: true` while one runs.

Private `refs/codebun/changes/*` are retained so results can be inspected after errors. Worktrees are cleaned automatically (`src/adapters/workspace/cleanup.ts`) when a workspace opens, every 6 hours in the desktop app, after an incorporation, and from "Clean now" in the Orchestrator: a worktree goes when its task has ended and its changes were incorporated, are empty, or it is older than 7 days (`WORKTREE_MAX_AGE_DAYS`). A running task's worktree and unreviewed changes under 7 days old are never removed; directories no task owns go after 7 days. Worktrees separate changes; they do not sandbox tools or external MCP servers.

## State and recovery

State lives in `${XDG_STATE_HOME:-~/.local/state}/codebun`; override the complete location with `CODEBUN_STATE_DIR`. SQLite keeps conversations, task records, messages, native references, approvals, checkpoints and integration journals. Access is local to the user.

The last successfully selected principal agent is saved globally and reused by new conversations, including after closing CodeBun or opening another workspace. Resuming a saved conversation restores that conversation's own agent. A failed agent switch does not replace the saved preference.

Switches wait for an acknowledged turn/cancellation boundary and reject commands from superseded principals. Running jobs from a previous process become unknown rather than automatically restarting. `/reconcile` displays current Git state and retained worktrees; `/reconcile confirm` records your inspection and allows a new instruction. It does not undo or replay an earlier tool call. An uncertain/partial incorporation retains its journal and backups; it is not retried automatically.

## Development

```sh
bun run typecheck
bun run test
bun run build
bun run test:binary
```

The layers and their dependency rules are in [architecture.md](architecture.md). To add a feature, an agent engine, a managed tool, a slash command, an MCP tool or a theme, follow [extending.md](extending.md).

Read-only native checks:

```sh
bun scripts/smoke.ts --engine=codex
bun scripts/smoke.ts --engine=antigravity
bun scripts/smoke.ts --engine=claude
bun scripts/native-settings-smoke.ts /tmp
bun scripts/contracts.ts
# The following use real model quota:
bun scripts/smoke.ts --engine=codex --live
bun scripts/smoke.ts --engine=claude --live
bun scripts/team-smoke.ts
bun scripts/goal-smoke.ts --live
```

`smoke.ts` creates only temporary test workspaces. `team-smoke.ts` tests real Codex → Antigravity delegation and then a principal handoff.

The checked-in workflow builds and tests on Linux and macOS. Build targets can be selected with `bun scripts/build.ts --target=bun-darwin-arm64` (matching native dependencies must be available). See [architecture](architecture.md).
