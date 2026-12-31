# CodeBun architecture

This guide is for contributors tracing a request or adding an integration. For instructions on running the app, start with the [operational reference](reference.md) and [desktop interface](interface.md).

The Rust window renders a conversation. The Bun host owns its state and coordinates work. Each coding agent runs its own model and tool loop. Two paths connect them. CodeBun sends a prompt through the agent's native protocol and receives progress events. An agent calls back into CodeBun through the Model Context Protocol (MCP) to delegate work, ask a question or inspect a result.

Open the [process diagram](codebun-architecture.mmd) in the desktop preview to see the window, optional phone client, control server, Git and SQLite boundaries.

The [voice diagram](voice.mmd) and [dictation and call sequences](voice.md) trace audio capture, live previews and when a transcript reaches the draft or the call attendant.

## From a message to an agent reply

```mermaid
sequenceDiagram
    participant UI as Rust window
    participant Host as Bun host
    participant Core as Coordinator
    participant Agent as Native session
    participant Bridge as CodeBun MCP bridge
    UI->>Host: submit with draft and attachments
    Host->>Core: Submit a user message
    opt Session needs opening or resuming
        Core->>Agent: EngineAdapter.open(options, sink)
        Agent-->>Core: NativeSession and capabilities
    end
    Core->>Agent: turn(prompt)
    loop While the native turn runs
        Agent-->>Core: EngineEvent via EventSink
        Core-->>Host: State change
        Host-->>UI: Snapshot or transcript delta
    end
    opt Agent requests a delegated task
        Agent->>Bridge: spawn_agent over stdio
        Bridge->>Core: Authenticated control request via ControlServer
        Core-->>Bridge: Task identity and initial state
        Bridge-->>Agent: MCP result
    end
    Agent-->>Core: TurnResult
    Core-->>Host: Settled turn and queue state
    Host-->>UI: Updated conversation
```

1. **Accept the command.** The [native link](../desktop/src/host/windows/native-link.ts) carries line-delimited JSON over stdio. The [chat handlers](../desktop/src/host/commands/host-chat-commands.ts) compose the draft and attachments, route slash commands and submit regular messages. A command acknowledgement can arrive before the answer.
2. **Choose a working directory.** [Session opening](../src/application/session-opening.ts) resolves the available workspace root. An editing delegate uses its worktree as `cwd` while `originCwd` identifies the original folder. A stored native session can resume only when its working directory matches. The coordinator adds instructions, memory, tools and the actor's bridge configuration.
3. **Open the native connection.** [AgentConnections](../src/application/agent-connections.ts) gates the adapter. Its `open(options, sink)` method returns a `NativeSession` with an ID and capabilities. The [domain contracts](../src/domain/types.ts) define `EngineAdapter`, `SessionOptions`, `NativeSession`, `EngineEvent` and `TurnResult`. Protocol-specific messages stay in the adapters.
4. **Run the turn.** [Principal turns](../src/application/principal-turns.ts) calls `turn(prompt)`. The adapter streams events through the actor's sink. [Actor events](../src/application/actor-events.ts) update messages, activity, tool steps, file writes and usage. The host projects visible state to the window. A tool result can arrive while more text is still streaming.
5. **Settle the turn.** A completed or cancelled turn returns a status and text. The coordinator handles queued messages and Goal continuation at turn boundaries. When the outcome is uncertain, [reconcile](reference.md#state-and-recovery) before issuing new work.

| Agent | Adapter and transport | Session and turn |
| --- | --- | --- |
| Codex | [App Server](../src/adapters/engines/codex.ts) over stdio | `thread/start` or `thread/resume`, then [turn/start](../src/adapters/engines/codex-turns.ts) |
| Claude Code | [Agent SDK](../src/adapters/engines/claude.ts) driving the installed CLI | `query` accepts a prompt stream and returns messages to the adapter |
| Antigravity, Cursor and installed registry agents | [Agent Client Protocol (ACP)](../src/adapters/engines/acp.ts) over stdio | `session/new` or supported `session/load`, then `session/prompt` and session updates |

### How an agent talks back

[ControlServer](../src/adapters/mcp/control.ts) issues an actor-specific token and supplies the bridge invocation and environment. An agent starts the [stdio MCP bridge](../src/adapters/mcp/bridge.ts) as a tool server. The bridge filters tools by role, validates arguments and [forwards requests](../src/adapters/mcp/control-client.ts) to the local Unix socket on Linux and macOS or named pipe on Windows. The server resolves the caller from the token and dispatches [control operations](../src/adapters/mcp/control-operations.ts). A tool's visibility and the caller's authority are separate checks.

For example, `spawn_agent` returns a managed task. [Delegation](../src/application/delegation.ts) applies limits and routing and prepares a worktree for an editing task. The delegate opens its own native session. The principal can send guidance with `send_message` and collect the outcome with `wait_agent`. A nonempty patch can trigger [independent review](reference.md#independent-review). The current principal must inspect the exact revision with `review_changes` before `apply_changes`. An agent's own native subagents have a separate lifecycle.

The bridge carries CodeBun operations. A third-party MCP server supplies its own tools to the native agent. Configuring one does not register a CodeBun control operation or a desktop view.

## How extensions reach a session or a screen

A **port** describes an operation the application needs. An **adapter** supplies it using a concrete protocol, program or store. The **composition root** chooses the implementations. For example, [SessionFactories](../desktop/src/host/composition/session-factories.ts) constructs the store, connected adapters, managed tools and control server. [createCoordinator](../src/composition/local-coordinator.ts) injects those dependencies alongside Git change integration and context readers. Tests can supply substitutes at the same boundaries.

| What you want to extend | Contract | Where it is wired | When it runs |
| --- | --- | --- | --- |
| A coding agent | `EngineAdapter` and `NativeSession` | [Built-in adapters](../src/adapters/engines/index.ts) and [registry adapters](../src/adapters/engines/registry/registry-agents.ts) | Opening a session and running turns |
| A tool that prepares sessions | [ManagedTool](../src/ports/managed-tool.ts) extends [SessionPreparer](../src/ports/session-tools.ts) | [Host managed tools](../desktop/src/host/composition/managed-tools.ts) | Status and installation on request, preparation before opening |
| A skill or external MCP server | [SessionContextReaders](../src/ports/session-context.ts) | [Registry](../src/adapters/mcp/registry.ts) and [workspace MCP sources](../src/adapters/workspace/mcp.ts) | Resolving a session's instructions and tools |
| A desktop feature | [FeatureManifest](../desktop/src/features/api/manifest.ts), [FeatureService and HostContext](../desktop/src/features/api/host.ts) | [Host registry](../desktop/src/features/registry.host.ts) and [native constructors](../desktop/native/src/screens/mod.rs) | Catalog at startup, ordinary services on first request |
| A CodeBun MCP tool | [Tool schema](../src/adapters/mcp/bridge-tools.ts) and control operation | [Bridge](../src/adapters/mcp/bridge.ts) and control server | When an authorized actor calls the tool |

### Example 1 · Adding CodeGraph to an agent

1. The Extensions screen asks the host for installation, enablement and folder index status. The host shares the [CodeGraph adapter](../src/adapters/codegraph/) across conversations. Installation, indexing and activation are separate actions.
2. At session open, the coordinator loads project-visible skills and managed MCP servers. Explicitly imported workspace MCP sources overlay same-name registry entries. It then awaits each preparer in order, RTK, Lightpanda and CodeGraph. Side questions only run preparers that opt in via `preparesSideQuestions`.
3. The adapter checks its preference, executable, existing agent configuration and index at the exact `cwd`. If ready, it adds the stdio server and instructions to `SessionOptions`. An unindexed worktree gets no managed CodeGraph server. The adapter leaves the user's configuration alone.
4. The engine adapter translates the prepared options to its native format. The new session can now query the index. Changing the preference leaves open sessions intact. See [CodeGraph recovery](codegraph.md#indexing-and-mcp-by-root) and [MCP configuration](agent-extensions.md).

### Example 2 · Refreshing Git status in the desktop app

The [Git sequence diagram](git-extension.mmd) follows the request, event and reply. This path works without asking a model to run Git.

1. The [Git manifest](../desktop/src/features/git/manifest.ts) describes a built-in view. The host sends `Snapshot.featureManifests` and `Snapshot.features`. The Rust screen sends the `plugin` command with feature ID `git`, request name `status` and the selected folder.
2. The [host command](../desktop/src/host/commands/host-extension-commands.ts) checks workspace file requests first and routes the remaining calls to [FeatureServices](../desktop/src/features/kernel/services.ts). The kernel checks registration and the `feature:git` preference, creates the service lazily, rechecks enablement and dispatches a known handler.
3. The [Git service](../desktop/src/features/git/host.ts) validates the selected root and binds the call to that folder. The [status handler](../desktop/src/features/git/overview-handlers.ts) reads the repository, branch, HEAD and changes and checks GitHub CLI availability. Its [command adapter](../desktop/src/features/git/commands.ts) runs processes through the injected `HostContext.exec`.
4. The service emits a `branch` event for subscribers and separately returns status to the caller. Disabling Git through `featureEnable` drops the service and prevents further calls. The kernel also reclaims idle services without active resources. The [feature guide](../desktop/src/features/README.md) covers resource ownership and the whiteboard's dedicated commands.

When the repository list and status overlap, [overview reads](../desktop/src/features/git/overview-reads.ts) share matching Git queries for the same folder, project and Git environment. A new request of the same kind starts a separate refresh. Starting or finishing a mutation prevents new readers from joining a pending refresh.

Use [Extending CodeBun](extending.md) for registration steps. Run `bun test tests/architecture-guards.test.ts tests/registry-agents.test.ts desktop/tests/agent-extensions-host.test.ts desktop/tests/plugin-lifecycle.test.ts desktop/src/features/git/host.test.ts` to exercise these boundaries.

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

In **Hybrid**, the principal runs locally. The scheduler in `desktop/src/host/execution/placement.ts` distributes delegates between this computer and enabled remote machines. It prefers fewer active tasks in the conversation and breaks ties by the total number of assignments. With no remote selected the session stays local, and a review stays local unless a rule requires remote work. An SSH machine is a candidate only with Internet and Credentials allowed and the task's agent signed in there. A remote-only delegate rule requires a matching executor. In **Dedicated**, the principal and delegates require a remote executor. The desktop still manages the local project, prepares filtered snapshots and verifies returned patches. Missing executors and failed remote requests never cause a local retry.

Configure the machine list under **Orchestrator → Execution and environments**. An explicit list replaces the inherited list for that scope. An empty list disables remote assignments there. Connecting a machine or choosing a browser destination alone grants no task access. The stored mode keys are `auto` and `isolated`. Legacy `standard` settings open as Hybrid with local execution.

**Direct task** on an enabled SSH machine runs a single instruction in an existing absolute directory on the server. A person sends it from the machine card, or the principal sends it with `spawn_agent`, `machine_id` and `directory` when asked for work on that machine. The remote Bun worker starts the principal's CLI with the SSH user's credentials. This requires Internet and Credentials permission in CodeBun. Use a trusted server and a restricted account. The SSH account determines access beyond the working directory. Container resource limits and network filters do not apply. The task sends no local project copy, creates no worktree and returns no patch. Changes take effect on the server. Each new direct task requires a fresh directory choice, so a retry or escalation of one is refused instead of becoming a project-copy task.

A principal switch first settles the current turn, then prepares the target native session. Only a successful transition advances principal generation. CodeBun delegates retain their engines and IDs. A generation fence protects CodeBun commands; native tool activity also has to reach its cancellation/completion boundary.

A process crash leaves uncertain work uncertain. Restoring a UI does not prove that every native external action was undone. No interrupted tool call is automatically replayed. Pending approval decisions are not transferred to another engine.

On Linux with a systemd user manager, every agent process starts in its own transient scope (`codebun-agent-<owner pid>-<n>-<suffix>.scope`) under `app-codebun.slice` (`src/adapters/process/agent-scope.ts`). The slice gets `CPUWeight=10`, so agents yield CPU to the interface and other apps, and memory limits that leave about 6 GB before throttling and 4 GB before an OOM kill, so a runaway agent is killed inside the slice and not the desktop. Each scope gets its own short, private `TMPDIR` under the CodeBun cache. Long cache paths use a private directory under `/tmp` to leave room for Unix socket names. When the agent exits, its scope is stopped, which ends whatever it left behind, even processes detached with `setsid` or `nohup`, and the `TMPDIR` is removed. CodeBun stops its live scopes on exit, and at startup it stops scopes and removes `TMPDIR`s whose owner process is gone. Without systemd, or with `CODEBUN_AGENT_SCOPE=0`, agents run as before, contained only by their process group.

Linux agent sessions with the CodeBun bridge receive [launchers](../src/adapters/process/build-budget.ts) on `PATH` for supported build, test and install commands. They count overlapping commands at launch and divide the available processors between them. A single command keeps its defaults under normal memory pressure. The desktop monitor can delay new heavy commands for up to 30 seconds during critical memory pressure. Running processes keep their initial settings. Absolute executable paths bypass the launchers. Package managers and scripts determine whether they use the suggested job count.

Fresh tasks have no inherited parent conversation. History search is scoped to the task actor, and delegated control applies to descendants. [Task reports](../src/application/task-reports.ts) let a parent share selected results with a local delegate by ID. The coordinator checks access and project scope, builds bounded previews and reads pages from the persisted task result. No additional copy of the report is stored for the receiving task. Native project instructions and filesystem access remain governed by their providers and project conventions.

## Goal lifecycle and principal configuration

[Goal rules](../src/domain/goal.ts) define pure transitions and objective instructions. The coordinator persists the first Goal task as the objective, increments its native turn count and continues only across confirmed completed turns while the objective remains active. A text reply never serves as the completion signal. `get_goal`, `update_goal_steps` and `update_goal` pass through the same authenticated control socket as delegation, and require the current principal. Completion or blocking requires nonempty evidence; completion also rejects nonterminal CodeBun delegates, including unknown outcomes. The coordinator does not independently verify the principal's evidence or infer acceptance from prose.

The [Goal connection check](../src/application/goal-bridge.ts) runs before dispatch on user turns and after a turn without progress. Codex checks the MCP tool list. Claude starts the CodeBun bridge first and checks its connection status. Both adapters read `get_goal` when direct calls are supported. Each session has up to four seconds for startup checks. If the check fails, CodeBun reopens the session once and checks again before sending anything. A persistent failure pauses the Goal. Repeated control calls, identical checklist updates and failed tools alone cannot sustain continuation.

Pause is persisted before requesting native cancellation. Cancellation, execution/authentication failure, principal handoff and process restart stop continuation without deleting the objective. An explicit resume inspects the current state through a new native instruction; uncertain execution must first be reconciled. Fresh reviewers receive only assigned task context and never inherit the principal Goal instructions. Historical changesets keep their existing review/incorporation lifecycle; they are not silently applied by a Goal status transition.

Plan supplies an analysis-only instruction and blocks editing delegation/incorporation at the coordinator boundary. Auto performs one requested turn. Goal adds continuation without replacing the provider's model/tool loop. Every mode uses native permission bypass for principals and delegates: Codex `never`/`danger-full-access`, Claude `bypassPermissions`, and Antigravity `--dangerously-skip-permissions`. Native tool approval callbacks are accepted automatically; actual input requests stay interactive. Cursor's permission requests are approved the same way. Claude routes `AskUserQuestion` through a PreToolUse hook because bypass skips the permission callback. Plan is not enforced by a filesystem sandbox.

Successful principal switches record the global `engine` and `mode` preferences and a per-engine `settings:<engine>` preference (model, effort, Ultracode). New conversations validate and use them, falling back to Codex and Auto; resumed conversations keep their saved values. Saved settings count as unconfirmed until a native session in the current process accepts them: if that first open is rejected for a reason other than authentication, the principal reconnects with native defaults, records the actual configuration and logs the fallback. Explicit choices made after that confirmation are never replaced; their failures surface as errors.

The coordinator persists pending user messages in a conversation-scoped queue and consumes them at settled native turn boundaries before Goal continuation. Cancellation, errors and recovery pause the queue. An explicit `steer` can instead reach the active turn when the native session supports it and the workspace roots are unchanged. A definite delivery failure puts the message back at the front of the queue. An unknown outcome produces a notice and avoids a duplicate send.

Composer attachments are persisted with the draft. Pasted text keeps its exact content; local file references keep canonical paths. They are combined into the native text prompt at submission, without executing shell-quoted paths or uploading file bytes. Long user content is only visually collapsed; the stored message and prompt retain the full text.

`ModelOption` carries native model identity, defaults and reported effort choices. Configuration validates these before opening a replacement principal session. A failed replacement retains the original settings and principal; a successful one records the actual native model ID and persists the selected effort and Ultracode preference. Ultracode resolution stays in the adapters: highest supported effort and thinking when exposed. It does not change delegation limits, provider authentication or billing.

Usage refresh fans out to each adapter independently, coalesces concurrent refresh requests and publishes each result as it settles. A provider error does not discard another result. The coordinator bounds each request to 30 seconds, does not switch native sessions for the conversation, and requests no model inference. Returned account windows remain separate from session usage. Missing limits are represented as unavailable rather than synthesized from token totals.

## Native authentication

Adapters use native probes to report account status. Cursor account usage is a separate operation that reads its access token. Codex checks its native login status and App Server account response; Claude Code checks `claude auth status --json`; Cursor checks `cursor-agent status`; Antigravity negotiates its native ACP session and reports authentication errors. Version availability and authentication are separate capabilities.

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

While an agent controls the computer (`Snapshot.computerControl`), the window starts a second `codebun-ui --computer-control-panel` process for the floating panel (`desktop/native/src/screens/computer_control`). It runs on X11 (XWayland in a Wayland session), the only way for the panel to stay above other applications without taking the keyboard from them. The window plays the host for it over the same line protocol, forwards only the fields the panel draws and relays `computerControlSet` and `computerControlAnswer`.

- **Snapshot**: everything the interface shows except transcript rows, pushed as deltas on coordinator changes and skipped when nothing visible changed. Task patches are left out and fetched on demand.
- **TranscriptDelta**: only the rows that are new or whose text changed since the last push, so a streaming reply costs one row per update, not the conversation.
- **Commands**: one request per user intention. They resolve when the request is accepted; progress arrives as snapshots. Slash commands run through one executor (`src/presentation/commands/commands.ts`) and their menus travel as `modal` events.

The interface keeps no agent state. The phone page (`desktop/src/remote-page`) is served by an opt-in LAN server in the host. It draws from the same snapshot as the native interface, reads agents from the same manifests, and may call only the commands in `remoteCommands` (`desktop/src/contracts/remote.ts`).

The bundle ships an MCP bridge (`desktop/src/host/bridge.ts`): native agents start it with the app's own Bun, and it connects back to the coordinator's control socket like `cb mcp-bridge` does. Official login commands run in a pseudo-terminal shown in the interface, because a window has no TTY to lend them; CodeBun still never reads what is typed there.

Conversations are stored in `codebun.db` in the state directory. A per-conversation lease keeps two coordinator instances from owning the same conversation.

### Local performance measurements

The [Dashboard](../desktop/src/features/dashboard/host.ts) compares the selected 7, 30 or 90 calendar days with the preceding period of equal length. [Performance metrics](../src/adapters/metrics/performance.ts) cover Goal progress, MCP reconnection attempts, avoided Git reads, refresh and queue latencies, and task outcomes. The 95th percentile uses the nearest rank. Queue wait covers tasks with a recorded start time. Git savings count identical reads served within a refresh. The comparison is descriptive and does not adjust for changes in workload.

On Linux the desktop samples running agent processes every five seconds. It records project peaks of summed resident memory and concurrent heavy commands, critical host samples and observed OOM kills when a dedicated cgroup counter is readable. Short-lived processes may fall between samples. The [sampler](../desktop/src/host/services/resource-sampler.ts) writes a summary after twelve readings or when the project leaves the sample. The local SQLite journal retains performance events for 180 days. A busy writer can cause a sample to be dropped.

### Agent connections and features

An agent engine has an `AgentManifest` in `src/adapters/engines/manifest.ts` and an adapter collected by `nativeAdapters` in `src/adapters/engines/index.ts`. `AgentConnections` (`src/application/agent-connections.ts`) wraps every adapter in a gate that refuses to open a session, run a turn or read usage unless the user connected that engine; a disconnected engine is only queried for its version and sign-in status, and is never started or given work. The coordinator leaves disconnected engines out of the delegation instructions and rejects tasks for them. The built-in set is compiled in. Installed [ACP Registry agents](extending.md#agents-from-the-acp-registry) join it at runtime through `syncRegistryAdapters()` and use the same connection gate.

Desktop features are registered in `hostFeatures` in `desktop/src/features/registry.host.ts`. See `desktop/src/features/README.md` for their service and native screen contracts.

### Limits

`maxActors` and `maxDepth` are runtime settings (`Coordinator.setLimits`), saved as the `limits` preference and applied at once: raising the limit starts queued tasks, lowering it lets running ones finish. Precedence is constructor argument, saved preference, environment, default (4 and 2).

### Languages

`src/i18n` holds the locale registry and typed dictionaries for the host and CLI. The native interface pairs Portuguese and English labels in views and looks up Spanish, French and German in `desktop/native/src/design/i18n/`. The remote page loads a dictionary from `desktop/src/remote-page/i18n/` on demand. The desktop host uses the saved preference or the system language and falls back to English for unsupported languages.
