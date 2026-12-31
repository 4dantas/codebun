# Agent extensions

Open **Extensions** to manage agent connections, desktop features and optional tools. Lightpanda and CodeGraph provide tools to agents. Neither supplies a model.

| Tool | Purpose |
| --- | --- |
| [Lightpanda](lightpanda.md) | Browse and inspect pages through MCP. Its screenshots show text. Check visual design in a graphical browser. |
| [CodeGraph](codegraph.md) | Look up symbols, references and dependencies in a locally indexed project. |

Each card shows installation status, version, errors and whether the tool is enabled. **Install** downloads an official distribution and checks its SHA-256 digest. Cancelling preserves the previous installation. CodeBun can also use a compatible executable on `PATH`.

**Use in sessions** takes effect when CodeBun opens a new agent session. Existing sessions keep their tools. Your MCP configuration takes precedence and CodeBun leaves the agent's files untouched.

For CodeGraph, select the workspace folder and choose **Index folder**. Opening Extensions or enabling the tool leaves the folder alone. The card distinguishes the global installation from the selected folder's index. You can cancel indexing or update an existing index. CodeGraph's own watcher and daemon keep the index current while its MCP clients are active.

**Rebuild index** repairs an incomplete index. Reopen sessions that were using it after the rebuild. Normal updates use `sync` and preserve active queries. Error details distinguish access issues, competing indexers and incompatible data. A session needs a complete index at its exact working directory. A separate worktree needs its own index.

Installation and indexing start no paid tasks and leave the provider, model and permissions unchanged. Managed bundles support Linux and macOS on x64 and arm64. Use the Linux bundle under WSL. Native Windows ZIP installation is outside this integration.

## MCP and skill registry

CodeBun writes `mcps.json` and `skills.json` with mode `0600`. The [secret store](../src/adapters/mcp/secret-store.ts) uses the system keychain for literal environment variables and header values. If storage is unavailable, new writes fail. CodeBun can still read an older private file. Explicitly setting `CODEBUN_SECRET_STORE=file` selects the legacy file backend for ordinary registry operations. The registry JSON retains the key names and empty fields. Opening an old registry migrates its literal values. When editing through the host API, leave a stored value blank to retain it. OAuth client secrets use the same store. Pass `null` to delete a client secret.

Commands, arguments, URLs, environment variables and headers accept `${NAME}`, `${NAME:-default}`, `${env:NAME}` and `${workspaceFolder}`. CodeBun resolves them when a session opens. A missing required variable skips that server and produces a system warning. Disabling a server or skill for a project also applies to its worktrees.

The host tests a managed server by listing its tools with an eight-second timeout. Discovery reads Claude Code, Codex, Cursor and Antigravity configurations. It preserves simple variable references and asks you to supply literal environment and header values when adding a server.

## Managing skills

**Extensions → Skills** opens the [skills.sh](https://skills.sh) catalog. The general extensions list shows installed skills and an **Explore catalog** shortcut. The composer’s **Manage → Skills** opens the same section.

**Explore** loads popular, trending, hot or official entries. Enter at least two characters to search across rankings. The [catalog client](../src/adapters/mcp/skill-catalog.ts) keeps recent responses in memory and marks saved results when a refresh fails. **Installed** works offline.

Selecting a skill or an extension with a known GitHub repository loads public metadata without credentials. The [metadata service](../src/adapters/github/extension-metadata.ts) keeps the catalog description when present and reads skill summaries from matching `SKILL.md` manifests. It caches each repository, manifest list and requested README separately for 24 hours under the registry’s `cache/github` directory. Saved results remain available if refresh fails. Opening **README** loads the repository document with external images and links disabled.

**Review and install** retrieves the skill folder from a public GitHub repository at a fixed commit. Review the Markdown and file list before confirming. For other sources, follow the provider link. The **+** button imports a local folder containing `SKILL.md`. Packages with symbolic links or unsafe paths are rejected.

The [skill library](../src/adapters/mcp/skill-library.ts) installs the reviewed files into the CodeBun registry. New skills start enabled globally. Switch a skill off for one project to keep it active elsewhere. **Check for update** compares a GitHub package with the installed version. Updates preserve project preferences and refuse to overwrite local edits or another publisher’s package. **Remove** deletes the managed copy across all projects.

## Managing MCP servers

Open `/mcp` in chat and select a server, or enter `/mcp server-name`. For a managed HTTP server, choose **Sign in with browser**, **Test connection** or **Sign out**. An unambiguous HTTP server found in the active agent’s configuration can be added to the project before sign-in. Use Extensions to review servers with headers or multiple configurations.

**Extensions → MCP servers** groups servers by sign-in state. **Test** lists tools for the selected folder. Select the count to inspect names and descriptions. Refreshing keeps results for unchanged servers. Under **Details**, choose **Sign in** for browser authentication or **Sign out** to end it. **Enabled in this project** overrides a global server for the displayed folder.

**Available to** lists the accounts allowed by the current space, project and conversation. **Sessions** shows which agents received the managed server and their workspaces. Use **Refresh list** to update these reports. **Connected** means the agent reports a connection. **Tools available** means Codex lists tools. **Connection unconfirmed** means the agent did not provide a connection status. A saved login and a successful test are separate from session status.

After you change a server in Extensions, affected principal sessions reload their configuration on the next message. Running turns continue. Use `/mcp server-name` to check the current agent and workspace in chat.

**Suggestions** combines catalog entries with servers already configured in an agent but missing from CodeBun. Each server appears once with its source agents. Opening Extensions or refreshing this group triggers discovery. **Add** opens a copy for review. Fill in the highlighted keys before saving. The list excludes `codebun-proxy`.

In **Settings**, keep a stored value's mask to retain it, enter a replacement, or clear the value or row to remove the key. Prefer environment references such as `${NAME}`. HTTP servers also accept optional headers and OAuth credentials. Select **Remove client secret** and save to delete that credential.

## Agent-managed servers

The principal and delegates can use `update_mcp_server` to add, edit or remove managed servers. For `project` scope, omitting `projectPath` selects the agent session's project root. Additions and removals appear as system messages. New sessions pick up the configuration.

For a private credential, pass `secret:ask` as the value of an `env` or `headers` entry to `update_mcp_server`. A new private registration defaults to project scope. Check the server, command or URL, keys, directory and scope on the native card. For multiple credentials, call `request_secret` for each field and pass its `secret-ref:` reference. The requesting agent can redeem each reference once in this conversation within 30 minutes. A failed registration can retry until expiry. The references and pending values live in memory. CodeBun asks for authorization before applying them.

**Once** allows a single MCP connection, which can serve multiple tool calls. **This conversation** allows the requesting agent to reconnect in the same conversation. Both modes need an unused server name and take effect on the next session opening. **Save to system** registers the server for the displayed scope and stores each credential through the operating system. Removing the server removes those credentials. The agent receives a relay configuration. The selected server receives the values and can save them or include them in its output. Approve only servers you trust.

## Private actions

Ask the agent to use a credential and wait for the masked card on the desktop. Keep the value out of chat, command arguments, URLs, labels and request bodies. Only the private input is protected. Review the destination and the full operation, then choose **Authorize** or **Cancel**.

The `use_secret` tool accepts a label and one action.

| Action | Where the credential goes | What the agent receives |
| --- | --- | --- |
| `command` | Standard input, without an added newline, on the principal’s computer or an enabled direct SSH target | Exit code |
| `https` | One header on the displayed HTTPS request, with no redirects | HTTP status |
| `browser` | One visible input on the approved HTTPS origin in the editing delegate’s [local live browser](live-browser.md) | Fill confirmation |
| `autopilot` | One text or password field of the approved HTTPS page on the [Autopiloto](autopilot.md) screen, which is submitted at once | Fill confirmation |

The card shows the request and the masked field first, then **Keep**, then **Where it goes** with the destination, the full operation and what the receiver can do with the value. **Just now** applies to a single operation. **This conversation** keeps the value in memory while the conversation stays open. **Save** stores it in the local OS credential store under a name, for the **Project**, the **Space** or **Global**, and fails if that store is unavailable, even with the legacy file backend selected. The agent can suggest the name with the optional `name` argument (`UPPER_SNAKE_CASE`).

A later request lists the saved secrets the project can use: its own, those of its space and the global ones. The one with the requested name is already chosen, so **Authorize** is enough. Every use still needs an authorization with the destination and operation in view. The process, site or service you authorize can read and store what it receives.

**Settings › Secrets** lists the saved names by scope with the last use and its destinations, never the values. **Add secret** saves one before an agent asks for it. Editing a secret replaces its value, changes where it is available or both, and never overwrites another secret with the same name. A secret whose project or space was removed stays in the list until you choose another place for it or remove it. The [named secret store](../src/adapters/mcp/named-secrets.ts) keeps the names in `named-secrets.json` with mode `0600`. A credential saved by an older version, which was bound to one exact operation, becomes a project secret named after its label the next time that operation is requested.

## How MCP calls appear in chat

[Tool presentation](../src/domain/mcp-tool-presentation.ts) normalizes `mcp__server__tool`, `functions.mcp__server__tool`, `mcp_server_tool` and `codebun-spawn_agent`. For single underscores, ACP uses the catalog and session server names to parse compound names. Codex supplies separate server and tool fields. ACP activity events retain the reported kind, path and line. The edited files list uses that path as its target.

CodeBun verbs use `mcp.<tool>.now` and `.done` in the [core dictionaries](../src/i18n) for every supported language. Arguments supply the target. `tool_call` displays the underlying tool and forwarded arguments. `tool_search` displays the query and search action. Chat resolves agent names for explicit references such as `wait_agent`'s `task_id` or `send_message`'s `target`.

`ToolStep.title` holds the completed action. The optional `progress` and `server` fields hold the running label and server. Third-party titles use the form “server · Read file”. Rust selects the icon with [mcp_server_glyph](../desktop/native/src/design/glyph.rs), shared with Extensions. To customize a CodeBun tool, add it to `codebunToolNames`, to `targetArguments` if it has a target, and to both dictionaries.

## OAuth sign-in for HTTP servers

For a new HTTP server, **Save and sign in** opens the browser even when the OAuth fields are empty. The form converts a multiword name like `Agent Space` to `agent-space` and previews the identifier. Adding a server preserves existing registrations with the same name.

**Sign in** sends `mcpOAuthStart`. CodeBun discovers the authorization server using `.well-known/oauth-protected-resource` and `.well-known/oauth-authorization-server`. Explicit scopes take precedence over the server’s Bearer challenge. If `oauth.clientId` is missing it registers a dynamic client. It opens the browser with PKCE S256 and `state` and listens at `http://127.0.0.1:<random-port>/callback` until a valid response or a five-minute timeout. **Sign out** (`mcpOAuthSignOut`) deletes the tokens. After sign-in or sign-out, the active conversation reloads its tools on the next message.

The [OAuth adapter](../src/adapters/mcp/oauth/) stores credentials under `mcp/<server>/oauth/{accessToken,refreshToken,expiresAt,clientId,clientSecret}`. It sends credentials only over HTTPS or to loopback HTTP destinations.

Agents see a stdio server running the `mcp-relay <server>` subcommand. Each new process reuses the saved login. It receives the registry location and, on Linux, the desktop session settings needed to access the keychain. Tokens stay out of agent configuration. The relay adds the bearer token on the final hop to the remote endpoint.

On use, the relay renews refreshable credentials within five minutes of expiry or after a 401. **Test connection** uses the same renewal path. If the remote server rejects an existing MCP session ID with HTTP 404, the relay starts a fresh session and retries the request once. It does not replay tool calls after ambiguous network failures. If the provider revokes access, use `/mcp server-name` to sign in again.
