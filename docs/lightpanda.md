# Lightpanda for agent sessions

[Lightpanda](https://github.com/lightpanda-io/browser) runs a stdio MCP server with `lightpanda mcp`. Once installed and enabled, it starts a separate process for each new agent session. CodeBun never runs `lightpanda agent` or configures a model provider for this integration.

Open **Extensions** and select **Lightpanda** to install, cancel, retry or enable **Use in sessions**. Installation leaves activation off by default. Changes apply to new sessions. Uninstalling removes only the managed binary and preserves executables on `PATH`.

Use Lightpanda to navigate, interact and inspect content and the DOM. Its `screenshot` tool renders text into a PNG without the page's images, fonts or CSS colors. Use a graphical browser to validate appearance. The session instructions explain this limit.

## Implementation

The [browser adapter](../src/adapters/browser/) handles detection, installation, preferences and session preparation. The [Extensions screen](../desktop/native/src/screens/extensions/) shows status. [Integration tests](../tests/lightpanda.test.ts) cover the lifecycle.

The server goes into each session's MCP configuration through Codex `mcp_servers` overrides, the Claude Code SDK's `mcpServers` or ACP's `session/new.mcpServers`. User configuration files remain unchanged.

The screen polls during installation with one request at a time. After cancellation, installation may still appear active during cleanup. The host shares one instance across conversations, cancels installation at shutdown and waits for cleanup.

## Detection and status

Status includes the `enabled` preference and one of `absent`, `installing` (with progress), `ready`, `error` or `unsupported`. An available browser includes `source` (`managed` or `path`), `version` and `path`. If reinstallation fails but the old browser still works, status remains `ready` with an `error` for display and retry.

Detection checks `$XDG_STATE_HOME/codebun/lightpanda/lightpanda` (default `~/.local/state/codebun/lightpanda/lightpanda`) before `PATH`. Candidates must be executable and respond to `lightpanda version`. The version cache tracks file identity and metadata. Removing, replacing or changing permissions on a file invalidates a previous success.

The installer selects `lightpanda-{x86_64|aarch64}-{linux|macos}`. It has no native Windows target. WSL uses the Linux installation. The version check rejects incompatible binaries.

## Managed installation

1. Query GitHub's latest stable release API. Reject metadata above 1 MiB, invalid JSON or an asset without a valid size.
2. Select the platform asset. Require a URL under `https://github.com/lightpanda-io/browser/releases/download/` and a `sha256:…` digest. A missing digest blocks download (`no-digest`).
3. Stream into an exclusive `.part` file in the same directory. Await each write and stop on disk errors. Compute SHA-256 incrementally. The received size must match the published size and any `Content-Length`.
4. Verify the hash, apply `chmod 755` and run `lightpanda version` with telemetry off. Allow ten seconds and 4 KiB each for stdout and stderr.
5. Stage metadata and check cancellation again. Renaming the executable publishes it. Failure or cancellation before that point keeps the old binary. A later failure to publish `install.json` is reported separately and leaves the verified browser available. These two files have separate commit points.
6. Remove temporary files on success, error or cancellation. Abrupt termination can leave temporary files behind. Detection ignores them.

The total deadline is five minutes, including stalled transfers. Each asset is limited to 256 MiB. Cancelling during the version check terminates the probe and prevents publication. Concurrent installation requests share the same operation.

GitHub supplies both digest and release metadata over TLS. The comparison detects corruption or substitution of the download. It provides no independent signature verification.

## Activation and precedence

The `lightpanda` preference defaults to off. CodeBun skips injection when disabled, when the browser is missing or when it finds an existing configuration. It recognizes the exact case-insensitive name `lightpanda` or the executable name, including official asset names. A name like `lightpanda-docs` alone does not block injection.

The adapter checks session MCP servers and the following files for both the working and original folders when they differ.

| Agent | Configuration checked |
| --- | --- |
| Codex | `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and `.codex/config.toml` between the nearest Git root and each session directory |
| Claude Code | `~/.claude.json`, including `projects[<directory>]`, `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`), `.mcp.json` and `.claude/settings.json` |
| Cursor | `~/.cursor/mcp.json` and `.cursor/mcp.json` |
| Antigravity | `~/.gemini/settings.json`, `~/.gemini/antigravity/mcp_config.json`, `~/.gemini/config/mcp_config.json` and `.gemini/settings.json` |

These checks avoid duplicate injection. They cover only part of each engine's configuration, managed policies and profiles. Additional Codex profiles and custom root markers fall outside this scan.

The injected server uses `{ type: "stdio", command: <binary>, args: ["mcp"], env: { LIGHTPANDA_DISABLE_TELEMETRY: "true" } }`. User-managed servers retain their own telemetry settings.

## Isolation and shutdown

Separate stdio processes isolate pages and cookies. Tools retain process access to the network, filesystem and environment. For example, `getEnv` can read environment variables. The agent adapter's permissions remain in effect.

CodeBun adds no separate process supervisor for the browser. Closing stdin ends an idle process. A pending tool can delay shutdown until its operation or timeout completes. The MCP SDK transport can escalate to SIGKILL.

## Sources and tests

See the upstream guides for [stdio MCP](https://github.com/lightpanda-io/browser#native-mcp-and-skill), [installation and Linux requirements](https://github.com/lightpanda-io/browser#install), [telemetry](https://github.com/lightpanda-io/browser#telemetry), [screenshot limitations](https://lightpanda.io/docs/reference/browser-tools#screenshot) and [release digests](https://api.github.com/repos/lightpanda-io/browser/releases/latest).

```sh
bun test tests/lightpanda.test.ts
LIGHTPANDA_BIN=/path/to/lightpanda bun test tests/lightpanda.test.ts
```

Without `LIGHTPANDA_BIN`, only the official binary test is skipped. The other tests use simulated executables and local servers.
