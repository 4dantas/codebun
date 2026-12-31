# CodeBun operational reference

Desktop workspace for native Codex, Claude Code, Google Antigravity, Cursor, OpenCode, Qwen Code and Kimi Code agents. CodeBun owns the conversation, context handoffs, mixed-agent tasks and reviewable worktrees; each engine keeps its native tools and execution loop.

## The `cb` command

Requires Git 2.40+ for editing delegates. Development requires Bun 1.4.3+; the compiled executable bundles its runtime.

```sh
bun install --frozen-lockfile
bun run build
bun run install:local
cb doctor --json
cb login codex
```

The interface is the desktop app below. `cb` is what a shell and the agents need beside it: `cb doctor` reports the installed agents and their sign-in, `cb login <codex|claude|antigravity|cursor|opencode|acp:qwen-code|acp:kimi-code>` runs the official login command, and `cb mcp-bridge` is the MCP bridge the agents are given.

`cb mcp-proxy` is an MCP server over stdio for agents that run outside CodeBun. It offers the MCP servers and skills managed in CodeBun that apply to the folder it starts in, with each server's tools prefixed by the server name. The app does not edit other agents' configuration: add the entry to the client's MCP settings yourself.

```json
{ "mcpServers": { "codebun-proxy": { "command": "cb", "args": ["mcp-proxy"] } } }
```

The installer atomically replaces `~/.local/bin/cb`, retaining an existing binary as `cb.previous`. It does not modify shell profiles. Install elsewhere with `bun scripts/install.ts --prefix=/your/prefix`.

## Desktop app

CodeBun Desktop runs the coordinator in a window with a native GPUI interface in Rust and a Bun host. The [release workflow](../.github/workflows/release.yml) builds the three desktop packages for version tags. See [desktop validation](releasing.md#desktop-validation) for platform checks.

Download the archive from the [latest release](https://github.com/4dantas/codebun/releases/latest) and extract it before opening the app.

| Platform | Artifact | Open |
| --- | --- | --- |
| Linux x64 | `CodeBun-linux-x64.tar.gz` | `CodeBun/codebun` |
| macOS on Apple Silicon | `CodeBun-macos-arm64.zip` | `CodeBun.app` |
| Windows x64 | `CodeBun-windows-x64.zip` | `CodeBun\CodeBun.exe` |

On Windows, open `CodeBun.exe` from Explorer. Use `CodeBun.cmd` in a terminal to see startup diagnostics. Both accept a workspace path.

On Linux x64 and Apple Silicon Macs, [`install.sh`](../install.sh) installs the latest release: the app goes to `~/.local/share/codebun/desktop` on Linux or `~/Applications/CodeBun.app` on macOS, and `cbun` goes to `~/.local/bin`.

```sh
curl -fsSL https://github.com/4dantas/codebun/raw/main/install.sh | sh
```

The macOS package has no Apple Developer ID or notarization, and the Windows package has no publisher signature. For a local Linux installation:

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
| OpenCode    | Installed `opencode acp`                              | Native `opencode auth login` or configured provider |
| Qwen Code   | `acp:qwen-code` via `qwen --acp`                     | Open `qwen` and use `/auth`                         |
| Kimi Code   | `acp:kimi-code` via `kimi acp`                        | Native `kimi login` or configured provider          |

Install [OpenCode](https://opencode.ai/docs/) with `npm install -g @opencode/cli`. In **Extensions → Agents**, select **OpenCode** and choose **Connect**. Use `/agent opencode` and `/model` to select an available provider and model. Use `/login opencode` to connect a provider that requires credentials. CodeBun maps Plan to OpenCode Plan and Auto and Goal to Build. The [ACP session](https://opencode.ai/docs/cli/acp) receives the workspace folders, the CodeBun bridge and enabled MCP servers. CodeBun leaves OpenCode’s configuration files untouched.

Install built-in agents' CLIs separately. For other agents, open **Extensions → Agents → Add from the ACP registry**. Install a compatible entry and connect it before selecting it as principal. See [agent extensions](agent-extensions.md) for session tools and MCP servers.

Install [Qwen Code](https://github.com/QwenLM/qwen-code) with `npm install -g @qwen-code/qwen-code` and [Kimi Code](https://github.com/MoonshotAI/kimi-code) with `npm install -g @moonshot-ai/kimi-code`. Both appear in **Extensions → Agents**. Choose **Connect** to enable either agent. Existing ACP installations keep their launch command and session IDs. Removing a registry installation leaves the npm executable in place and restores the built-in connector on `PATH`.

Use `/agent acp:qwen-code` or `/agent acp:kimi-code` to switch agents. The same IDs work in `spawn_agent.engine` and `/login`. Check executable availability with `cb doctor --json`. When the CLI supports session deletion, CodeBun discovers models and checks login by opening and deleting a temporary ACP session without sending a prompt. The usage panel shows context consumption when the active session reports it. Account quotas remain unknown.

CodeBun runs their unchanged installed executables and reuses the account already signed in there. Claude Code can use your own existing Claude subscription; an API key remains an optional native configuration. CodeBun does not change the configured billing method. The one credential it reads is Cursor's access token, used only to query Cursor's account usage. See [Claude Code authentication conditions](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) for the distinction between signing in to the native binary and offering a separate credential service.

If a native session requires login, CodeBun offers **Sign in** or **Not now**. Signing in opens a terminal in the app with the official login command; the conversation and its draft stay as they were. You can also use `/login [agent]` in the chat or `cb login <agent>` from the shell. These invoke `codex login`, `claude auth login`, `agy acp --login`, `cursor-agent login`, `opencode auth login`, `qwen` (use `/auth`) or `kimi login` directly. Browser authorization, codes, passwords and credential storage belong to the native CLI; they never become chat messages or CodeBun state.

A successful login reconnects the requested agent. CodeBun does not resend a previous chat message automatically. Delegates blocked before their first native turn can resume from the queue with their original worktree; an already dispatched operation follows the normal failure/reconciliation rules. Dismiss the prompt with Escape or **Not now** to continue editing the saved draft. Closing that terminal cancels the login.

Native session capabilities determine model selection, resume and exposed commands. If native resume is unavailable, CodeBun retains its own conversation and passes a fresh-session handoff. Native internal subagents retain their provider-specific lifecycle; CodeBun-managed tasks have a separate task tree.

## Chat commands

The screens and shortcuts are described in the [interface reference](interface.md). Type `/` at the beginning of the composer to see commands; continue typing to filter.

Use `/help` for the complete command list. Useful commands:

```text
/agent codex|claude|antigravity|cursor|opencode|acp:qwen-code|acp:kimi-code
/login [codex|claude|antigravity|cursor|opencode|acp:qwen-code|acp:kimi-code]
/model [native-model-id]
/effort [native-effort]
/mode [goal|plan|auto]
/new [first message]
/ultracode [on|off]
/usage [refresh]
/goal [status|pause|resume|remove]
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

Stop or `/goal pause` pauses the objective. An execution error, missing login, process restart or principal switch also leaves it paused, and the goal bar shows why when CodeBun paused it after an error or while waiting for input. Removing the goal returns the conversation and the default of new ones to Auto. Inspect any uncertain work with `/reconcile`; `/goal resume` explicitly continues the same objective without automatically replaying an earlier action. `/goal status` shows its state, turn count and evidence. A new task after completion starts a new objective.

**Plan** instructs the agent to analyze and plan without executing changes, and refuses CodeBun editing delegation and incorporation. **Auto** runs one requested task.

All modes start principals and delegates with native permission bypass: Codex uses `never` approvals and `danger-full-access`, Claude uses `bypassPermissions`, Antigravity uses `--dangerously-skip-permissions`, and the permission requests of agents connected over ACP (Cursor, OpenCode and registry agents) are approved. A read-only ACP session, such as an analysis delegate, refuses them instead. Tool approvals and empty MCP consent forms are accepted automatically. [Copiloto](computer-control.md) keeps its own approvals. Questions requiring task information remain interactive. Plan is a workflow instruction, not a filesystem sandbox; operating-system and managed provider restrictions still apply.

Model and Effort choices come from the active native catalogue. A provider without reported effort levels displays that limitation. **Ultracode** requests the highest supported native effort and enables native thinking where advertised. It is separate from the saved Effort setting: disabling Ultracode returns to that choice. Moving to an incompatible model clears incompatible settings; changing provider does not copy another provider's effort values. Settings are saved with the conversation and apply to its principal session.

## Account usage

`/usage` or the Usage screen queries the connected agents concurrently, showing each result as it arrives. It does not switch the principal, send a model task or change the conversation. Results include native quota windows, remaining percentages or credits and reset times only when supplied by the provider. A login requirement, unsupported endpoint or failed query is reported separately for each agent; absent data is not displayed as zero. Provider account limits differ from the token/cost information reported by a particular session, and refreshing does not alter authentication or billing.

Codex uses App Server account rate limits. Claude uses the installed SDK's experimental usage query where available. Antigravity uses its native `/usage` command and accepts quota data only when the CLI confirms zero inference turns. Cursor is queried at its account dashboard API with the token of the native login. OpenCode uses `opencode stats --json` for local token and cost totals; it reports no account quota windows.

## Delegation and changes

Agents receive a CodeBun MCP bridge. Delegation: `spawn_agent`, `list_agents`, `send_message`, `wait_agent`, `interrupt_agent`, `review_changes`, `apply_changes`, `propose_model_profile`. Conversation: `get_context`, `search_history`, `ask_user`, `remember`, `recall`, `forget`, `list_skills`, `read_skill`. Goal and Plan: `get_goal`, `update_goal`, `update_goal_steps`, `exit_plan_mode`. Window: `show_in_panel`, `draw_on_whiteboard`, `get_diagnostics`, `get_editor_state`, and `live_browser` for delegates. Computer: [`control_computer`](computer-control.md), for the principal and editing delegates on a supported system. [`use_autopilot`](autopilot.md) reaches the same agents while Autopiloto is installed and ready. The [private card](agent-extensions.md#private-actions) supports `use_secret`, `request_secret` and `update_mcp_server`. The local desktop principal can [start projects from chat](interface.md#starting-projects-from-chat) with `list_project_commands`, `run_project_command`, `list_project_containers` and `start_project_container`. A principal on an engine that loads tools on demand sees the less used ones through `tool_search` and `tool_call`. `show_in_panel` answers `shown: false` and `draw_on_whiteboard` answers `requested: false`, each with the reason, when the window cannot show the result. `spawn_agent` accepts an optional `model` and `effort` for the delegate (validated by its engine when the session opens, and ignored when the task lands on a different pinned engine) and a `timeout_ms`; past the limit the task is cancelled like a user interruption, its error states the limit, and existing edits stay in the worktree. The current principal alone can access `get_goal` and `update_goal`; a delegate or superseded principal cannot finish the conversation's objective.
The [call attendant](voice.md#calls) has a separate read-only session with `get_context`, `search_history`, `list_agents`, `spawn_agent` (analysis only), `wait_agent`, `interrupt_agent` and `end_call`. It uses `ask_principal` to queue a request like a typed message, or `ask_delegate` on a call about a delegate. The attendant hears the result if the call is still open. Only a turn with speech from the caller can request `end_call`. The main session continues after hang-up.

### Questions with context and previews

`ask_user` accepts supporting Markdown in `detail`. On desktop, visual questions appear in the chat above the composer and keep supporting text under **Show context**. Put essential information in the question itself.

Selecting an option opens its preview in the conversation’s right sidebar. Selecting a different option updates the same tab. Closing the tab keeps the choice. **Send** confirms the answers. Each question takes `options` with matching `descriptions` and optional `previews` in the same order.

| Kind | Shows |
|---|---|
| `board`, `list`, `timeline` | the question's `previewItems`: `title` and optional `id`, `stage`, `assignee`, `start` and `due` (`YYYY-MM-DD`) |
| `markdown` | its own `content` |
| `html` | its own `content`, one self-contained page without network access |

The person can filter the sample by assignee and move items between stages; the sample keeps those changes from one option to the next and none of them reach the agent. A change suggested for a chosen option returns in `notes`, keyed by question like `answers`. A preview without items or content is refused with the reason. The `preview` of an option in Claude's AskUserQuestion appears as a `markdown` preview. The phone page shows the same previews, with `html` always static.

Default limits are four CodeBun-managed actors including the principal, with nesting depth two. Change the agent limit in the Orchestrator; the choice is saved and applies at once. `CODEBUN_MAX_AGENTS` and `CODEBUN_MAX_DEPTH` set the defaults until then. Native internal descendants are not counted as universally managed processes.

Fresh tasks receive the assigned prompt and native project instructions. Their history searches stay within their own messages. Queued messages are delivered at supported turn boundaries. A principal can switch engines while CodeBun delegates continue on their original engines.

### Reusing task reports

A local MCP task can receive selected reports without inheriting parent chat. Pass up to four completed task IDs in `spawn_agent.context_task_ids`. The caller must manage each source task in the same conversation and project root. Independent reviews, discarded sources and isolated or direct SSH destinations are excluded. The delegate sees a short preview of each report and can read the original using `get_context`. Reports describe the source checkout. Verify relevant claims against the receiving worktree before relying on them.

`get_context` with `task_id` reads a managed or explicitly shared report. Pages default to 3,000 UTF-16 code units. Set `limit` between 2 and 12,000 and pass the returned `next_offset` as `offset` until it is absent. Pages keep surrogate pairs together. Without `task_id`, the tool returns the usual context and workspace roots.

`wait_agent` returns the full report by default. Use `preview: true` to keep the beginning and end of long results. Reading a finished task through this tool clears its pending notification for that principal. Handoffs omit duplicate report bodies from recent messages and keep the original transcript intact.

Each editing task targets one Git repository and receives a detached worktree containing a snapshot of tracked modifications and nonignored new files. Ignored files are not copied automatically; an executable `.codebun/worktree-setup` in the repository runs once inside the new worktree (with `CODEBUN_ORIGIN_ROOT` and `CODEBUN_WORKTREE` in its environment) to install dependencies or link ignored directories, and a nonzero exit fails the task before dispatch with the script's last lines. A folder can also declare [project actions](interface.md#project-actions) in `.codebun/actions.json`. The original index and user branch are not staged, reset or stashed. Snapshots use private Git objects/refs, and native worktree execution uses the same permission bypass as the principal. Claude uses `projectConfigRoot`; Codex origin settings are passed as session overrides, and missing project instruction files are supplied with their original scope.

For this repository, [worktree setup](../.codebun/worktree-setup) copies dependency directories into each editing worktree. Linux uses copy-on-write when the filesystem supports it. Other projects supply their own setup. See [queue controls and local integration checks](execution.md#queue-and-machine-status).

The current principal must read `review_changes` before `apply_changes` for the exact result revision. Both local and dedicated principals wait for the configured independent review of a nonempty delivery. Running reviews, unresolved findings and failed verification commands block incorporation. A pending integration error appears in `review_changes` as `integrationError`. Incorporation performs a three-way merge against the current user state, checks destination files, keeps the real index intact and journals recoverable file backups. Conflicts leave both inputs available. Separate repositories have separate outcomes.

### Independent review

When an editing delegate finishes with a non-empty diff, CodeBun starts a review (`src/application/review.ts`): a fresh read-only delegate (`task: "review"`, Plan permissions, none of the parent's chat), on another connected agent than the author's when there is one, counted against the agent limit like any delegate. "Review what delegates deliver" in the Orchestrator turns it off (on by default). The desktop Source control screen's "Review changes" starts the same review over a folder's uncommitted changes, untracked files included. The prompt carries the diff (80,000 characters at most), the author's report and `REVIEW.md` from the project root, else `.codebun/REVIEW.md`: priorities, conventions and areas to ignore.

The reviewer must answer JSON (`{"findings":[{severity: bug | warning | security, file, line?, title, explanation}]}`); the host validates every field and keeps only relative paths inside the repository. Any other reply becomes one text finding, so nothing is lost silently. Findings live on the reviewing task's `review` (`of` the reviewed task id, or `local` with its folder) and are `open` (needs you), `fixing`, `fixed` or `invalid`. "Fix" sends the finding to its author: the delegate while it still takes messages, the principal otherwise; "Invalidate" dismisses it. Reviewing again passes the open findings' ids to the reviewer: what it no longer reports becomes `fixed`, an invalidated finding stays invalid, and an out-of-format reply changes nothing. `review_changes` includes the open findings of the newest review and `reviewing: true` while one runs.

Repeated local reviews of an editing task can use a shorter prompt with a list of changed files and the delta. The last completed review must have returned structured findings against the same base. The reviewer can inspect the original changes in the worktree. Older records, isolated execution, missing or oversized deltas and smaller full diffs use the full review format.

Private `refs/codebun/changes/*` are retained so results can be inspected after errors, until their session is deleted together with its checkpoints and delegate worktrees. Worktrees are cleaned automatically (`src/adapters/workspace/cleanup.ts`) when a workspace opens, every 6 hours in the desktop app, after an incorporation, and from "Clean now" in the Orchestrator: a worktree goes when its task has ended and its changes were incorporated, are empty, or it is older than 7 days (`WORKTREE_MAX_AGE_DAYS`). A running task's worktree and unreviewed changes under 7 days old are never removed; directories no task owns go after 7 days. Worktrees separate changes; they do not sandbox tools or external MCP servers.

## State and recovery

State lives in `${XDG_STATE_HOME:-~/.local/state}/codebun`; override the complete location with `CODEBUN_STATE_DIR`. SQLite keeps conversations, task records, messages, native references, approvals, checkpoints and integration journals. Access is local to the user.

The last successfully selected principal agent is saved globally and reused by new conversations, including after closing CodeBun or opening another workspace. Resuming a saved conversation restores that conversation's own agent. A failed agent switch does not replace the saved preference.

Switches wait for an acknowledged turn/cancellation boundary and reject commands from superseded principals. Running jobs from a previous process become unknown rather than automatically restarting. `/reconcile` displays current Git state and retained worktrees when something was interrupted, and otherwise only says there is nothing to reconcile; `/reconcile confirm` records your inspection and allows a new instruction. It does not undo or replay an earlier tool call. An uncertain/partial incorporation retains its journal and backups; it is not retried automatically.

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
