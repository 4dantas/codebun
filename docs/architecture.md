# Architecture

The desktop app's Bun host (`desktop/src/host`) owns workflow state, and its native GPUI interface in Rust (`desktop/native`) renders snapshots. Native engine subprocesses run model/tool loops. The MCP stdio bridge connects to its coordinator over a Unix socket on Linux and macOS or a named pipe on Windows. Each agent authenticates with its own token.

## Layers

The code follows a ports-and-adapters layout: the centre declares what it needs, the edge implements it, and one place wires the two. Source dependencies point inward only.

The core (`src/`):

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Types and pure rules: goal transitions, review findings, task metrics, usage, the model catalogue (`src/domain/models`). No IO. | `domain`, `i18n` |
| `src/ports` | Contracts the centre declares and the edge implements: persistence, change integration, session tools, session context readers, the review guide reader, engine profiles, workspace discovery. | `domain`, `ports` |
| `src/application` | Use cases: the coordinator, delegation and its independent review, principal and goal turns, session opening, approvals, limits, model profiles and routing, the agent connection gate. | `domain`, `ports`, `application`, `i18n` |
| `src/adapters` | Everything that touches the outside, one folder per area: `engines` (native agent protocols and their manifest), `storage` (SQLite journal), `workspace` (JSONC loading, Git snapshots and merges, instructions), `mcp` (control socket, bridge, server registry), `auth`, `browser`, `codegraph`, `rtk`, `memory`, `metrics`, `insights`, `process`, `updates`, `voice`. | any layer below `composition` |
| `src/presentation` | Slash commands (`src/presentation/commands`) and formatting shared by more than one front end. | `domain`, `ports`, `application`, `presentation`, `i18n` |
| `src/composition` | The composition root: `local-coordinator.ts` gives the coordinator its concrete adapters, `local-commands.ts` does the same for slash commands. | everything |
| `src/i18n` | The typed translator and the dictionaries. | `i18n` |

The desktop app (`desktop/src/`):

| Folder | Holds |
|---|---|
| `desktop/src/host` | The Bun host of a window: `ports` (what a command or a session may ask of the host), `composition` (concrete factories and contexts), `commands` (one handler per user intention), `sessions`, `windows`, `workspace`, `voice`, `services`. |
| `desktop/src/features` | In-repository extensions of the IDE: the public API (`desktop/src/features/api`), the kernel that makes and drops services, the registry, one folder per feature. |
| `desktop/src/contracts` | The protocol with the native interface and with the phone page. Imports only `src/domain`, `src/ports`, `src/i18n` and the feature API. |
| `desktop/src/remote-page` | The page a phone opens, in the layers of the native interface: `i18n`, `design`, `host`, `shell`, `conversation`, `screens`, `root`. Each imports only the ones before it. |

The native interface (`desktop/native/src/`): `design` (theme, kit, formatting, illustrations), `host` (link, model and store of what the Bun host sends), `shell` (window frame, menus, dialogs), `conversation` (chat, composer, bars, sessions), `screens` (one folder per screen), `root` and `app.rs` (composition). Each module imports only the ones before it in that list.

See [extending.md](extending.md) for extension paths and registration.

`tests/architecture-guards.test.ts` enforces these directions for TypeScript, for the phone page and for Rust. `tests/fixtures/architecture-known-violations.json` is empty and stays empty: a dependency that points the wrong way is a design error to fix, not a line to add.

Roots, repositories and worktrees are distinct. Multiple roots can reference one repository; an editing task maps its root-relative directory into a per-task worktree. Cross-repository work uses related tasks. Source workspace/config files are never rewritten.

## Execution boundaries

A principal switch first settles the current turn, then prepares the target native session. Only a successful transition advances principal generation. CodeBun delegates retain their engines and IDs. A generation fence protects CodeBun commands; native tool activity also has to reach its cancellation/completion boundary.

A process crash leaves uncertain work uncertain. Restoring a UI does not prove that every native external action was undone. No interrupted tool call is automatically replayed. Pending approval decisions are not transferred to another engine.

On Linux with a systemd user manager, every agent process starts in its own transient scope (`codebun-agent-<owner pid>-<n>-<suffix>.scope`) under `app-codebun.slice` (`src/adapters/process/agent-scope.ts`). The slice gets `CPUWeight=10`, so agents yield CPU to the interface and other apps, and memory limits that leave about 6 GB before throttling and 4 GB before an OOM kill, so a runaway agent is killed inside the slice and not the desktop. Each scope gets its own `TMPDIR` in `~/.cache/codebun/agent-tmp/`. When the agent exits, its scope is stopped, which ends whatever it left behind, even processes detached with `setsid` or `nohup`, and the `TMPDIR` is removed. CodeBun stops its live scopes on exit, and at startup it stops scopes and removes `TMPDIR`s whose owner process is gone. Without systemd, or with `CODEBUN_AGENT_SCOPE=0`, agents run as before, contained only by their process group.

Fresh tasks have no inherited parent conversation. Context and search are scoped to the task actor, and delegated control applies to descendants. Native project instructions and filesystem access remain governed by their providers and project conventions.

## Goal lifecycle and principal configuration

`domain/goal.ts` contains pure transitions and objective instructions. The coordinator persists the first Goal task as the objective, increments its native turn count and continues only across confirmed completed turns while the objective remains active. A text reply never serves as the completion signal. `get_goal` and `update_goal` pass through the same authenticated control socket as delegation, and require the current principal. Completion or blocking requires nonempty evidence; completion also rejects nonterminal CodeBun delegates, including unknown outcomes. The coordinator does not independently verify the principal's evidence or infer acceptance from prose.

Pause is persisted before requesting native cancellation. Cancellation, execution/authentication failure, principal handoff and process restart stop continuation without deleting the objective. An explicit resume inspects the current state through a new native instruction; uncertain execution must first be reconciled. Fresh reviewers receive only assigned task context and never inherit the principal Goal instructions. Historical changesets keep their existing review/incorporation lifecycle; they are not silently applied by a Goal status transition.

Plan supplies an analysis-only instruction and blocks editing delegation/incorporation at the coordinator boundary. Auto performs one requested turn. Goal adds continuation without replacing the provider's model/tool loop. Every mode uses native permission bypass for principals and delegates: Codex `never`/`danger-full-access`, Claude `bypassPermissions`, and Antigravity `--dangerously-skip-permissions`. Native tool approval callbacks are accepted automatically; actual input requests stay interactive. Cursor's permission requests are approved the same way. Claude routes `AskUserQuestion` through a PreToolUse hook because bypass skips the permission callback. Plan is not enforced by a filesystem sandbox.

Successful principal switches record the global `engine` and `mode` preferences and a per-engine `settings:<engine>` preference (model, effort, Ultracode). New conversations validate and use them, falling back to Codex and Auto; resumed conversations keep their saved values. Saved settings count as unconfirmed until a native session in the current process accepts them: if that first open is rejected for a reason other than authentication, the principal reconnects with native defaults, records the actual configuration and logs the fallback. Explicit choices made after that confirmation are never replaced; their failures surface as errors.

The coordinator persists pending user messages in a conversation-scoped queue and consumes them only at settled native turn boundaries, before Goal continuation. Cancellation, errors and recovery pause the queue. Each dispatched message enters the ordinary user history and native turn path, so there are no concurrent principal turns or synthetic provider steering APIs.

Composer attachments are persisted with the draft. Pasted text keeps its exact content; local file references keep canonical paths. They are combined into the native text prompt at submission, without executing shell-quoted paths or uploading file bytes. Long user content is only visually collapsed; the stored message and prompt retain the full text.

`ModelOption` carries native model identity, defaults and reported effort choices. Configuration validates these before opening a replacement principal session. A failed replacement retains the original settings and principal; a successful one records the actual native model ID and persists the selected effort and Ultracode preference. Ultracode resolution stays in the adapters: highest supported effort and thinking when exposed. It does not change delegation limits, provider authentication or billing.

Usage refresh fans out to each adapter independently, coalesces concurrent refresh requests and publishes each result as it settles. A provider error does not discard another result. The coordinator bounds each request to 30 seconds, does not switch native sessions for the conversation, and requests no model inference. Returned account windows remain separate from session usage. Missing limits are represented as unavailable rather than synthesized from token totals.

## Native authentication

Adapters report known account status without reading provider credential stores. Codex checks its native login status and App Server account response; Claude Code checks `claude auth status --json`; Cursor checks `cursor-agent status`; Antigravity negotiates its native ACP session and reports authentication errors. Version availability and authentication are separate capabilities.

The coordinator records authentication requests with the exact requested engine, model, mode and workspace root. The unchanged official login executable gets a terminal of its own: inherited streams under `cb login`, a pseudo-terminal in the desktop app. CodeBun does not parse or persist login input. The UI preserves the composer when the prompt is dismissed. Login failure or cancellation preserves the requested connection for another login attempt; dismissing the prompt clears that pending request.

Successful login reconnects the intended principal session without replaying a chat message. Only delegated tasks that failed before dispatch may be requeued automatically; their original snapshot/worktree remains attached. A native turn that was already dispatched is never repeated merely because login succeeded. An uncertain native outcome keeps its reconciliation requirement.

Claude runs through the official Agent SDK with the installed unchanged binary and the user’s native account/configuration. Personal subscription authentication and optional API configuration stay owned by that binary. CodeBun does not broker provider tokens or override the chosen billing method. See [native authentication conditions](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

## Changes

Snapshots use an alternate Git index, preserving the real index. After `git worktree add`, an executable `.codebun/worktree-setup` from the snapshot runs once inside the worktree so delegates can execute tests; it never runs in the user's tree, its failure fails the task before dispatch, and anything it writes outside ignored paths would appear in the delegate's patch. Delegates may carry their own model, effort and wall-clock limit; the limit cancels through the ordinary interruption path and leaves the worktree for review. The delegate result has an immutable revision/ref and a patch relative to its input snapshot. Incorporation uses Git's three-way tree merge, verifies current destination content, and persists operation backups before materializing files. Own concurrent incorporations are serialized per repository. External editors cannot be forced to honor advisory application coordination; conflicts/divergence are surfaced and interrupted operations are retained.

## Compatibility

Runtime sessions record the actual probes and capabilities of the installed CLIs; a newer CLI release requires verifying its contract. CodeBun updates a vendor CLI only when the user asks, by running that CLI's official updater.

Primary integration sources: [Codex App Server](https://learn.chatgpt.com/docs/app-server), [Claude SDK](https://code.claude.com/docs/en/agent-sdk/overview), [Antigravity ACP](https://antigravity.google/docs/cli/acp/), [ACP sessions](https://agentclientprotocol.com/protocol/v1/session-setup), [VS Code workspaces](https://code.visualstudio.com/docs/editing/workspaces/multi-root-workspaces).

## Desktop app

`desktop/src/host/native.ts` runs on Bun and starts one native interface process (`codebun-ui`, `desktop/native`) per window, each with its own `Host`. `Host` (`desktop/src/host/host.ts`) owns the `Coordinator`, `ControlServer` and agent connections and feature services for the open workspace. The CLI provides diagnostics, native login and the MCP bridge. The interface talks to its host over a local line-delimited JSON link (`desktop/src/host/windows/native-link.ts`) with the contract in `desktop/src/contracts/protocol.ts`:

- **Snapshot**: everything the interface shows except transcript rows, pushed as deltas on coordinator changes and skipped when nothing visible changed. Task patches are left out and fetched on demand.
- **TranscriptDelta**: only the rows that are new or whose text changed since the last push, so a streaming reply costs one row per update, not the conversation.
- **Commands**: one request per user intention. They resolve when the request is accepted; progress arrives as snapshots. Slash commands run through one executor (`src/presentation/commands/commands.ts`) and their menus travel as `modal` events.

The interface keeps no agent state. The only web page is the one a phone opens (`desktop/src/remote-page`), served by an opt-in LAN server in the host. It draws from the same snapshot as the native interface, reads agents from the same manifests, and may call only the commands in `remoteCommands` (`desktop/src/contracts/remote.ts`).

The bundle ships an MCP bridge (`desktop/src/host/bridge.ts`): native agents start it with the app's own Bun, and it connects back to the coordinator's control socket like `cb mcp-bridge` does. Official login commands run in a pseudo-terminal shown in the interface, because a window has no TTY to lend them; CodeBun still never reads what is typed there.

Conversations are stored in `codebun.db` in the state directory. A per-conversation lease keeps two coordinator instances from owning the same conversation.

### Agent connections and features

An agent engine has an `AgentManifest` in `src/adapters/engines/manifest.ts` and an adapter collected by `nativeAdapters` in `src/adapters/engines/index.ts`. `AgentConnections` (`src/application/agent-connections.ts`) wraps every adapter in a gate that refuses to open a session, run a turn or read usage unless the user connected that engine; a disconnected engine is only queried for its version and sign-in status, and is never started or given work. The coordinator leaves disconnected engines out of the delegation instructions and rejects tasks for them. The set of engines is closed at compile time.

Desktop features are registered in `hostFeatures` in `desktop/src/features/registry.host.ts`. See `desktop/src/features/README.md` for their service and native screen contracts.

### Limits

`maxActors` and `maxDepth` are runtime settings (`Coordinator.setLimits`), saved as the `limits` preference and applied at once: raising the limit starts queued tasks, lowering it lets running ones finish. Precedence is constructor argument, saved preference, environment, default (4 and 2).

### Languages

`src/i18n` holds a typed translator and the Portuguese and English dictionaries used by the host and the CLI; the native interface keeps its strings beside each view. The desktop host sets the locale from the saved preference or the system language. Text sent to models stays in English.
