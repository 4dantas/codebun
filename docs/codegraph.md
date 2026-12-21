# Managed CodeGraph for CodeBun sessions

[CodeGraph](https://github.com/colbymchenry/codegraph) provides local code intelligence over MCP. The [adapter](../src/adapters/codegraph/) installs the official bundle, saves the enablement preference and prepares new sessions. It never runs `codegraph install`, `upgrade`, `uninstall`, remote scripts or AI models. Agent configuration, provider, credentials and permissions remain unchanged.

## Lifecycle

Installation, activation and indexing are independent actions. Activation defaults to off. Session preparation only adds the MCP server and its instructions.

Uninstalling disables the tool for new sessions and removes unused managed bundles. It leaves executables on `PATH`, project indexes in `.codegraph`, CodeGraph daemons and open sessions alone. The host retains a bundle for as long as a host process that supplied its path to a session or indexer exists, including in other windows. The runtime can load files later.

The executable and each folder's index have separate states. A ready index can coexist with a missing CLI. Each check reads the current database and retains the last error until a successful retry. If the CLI fails after it writes the completion marker, the index appears ready with an error. Only CodeGraph writes the marker. The UI localizes the error code and limits technical details, stripping control characters.

The host shares one instance across conversations. It resolves folders to authorized workspace paths before inspection or indexing. Access decisions belong to the host. Shutdown cancels and waits for pending installations and indexing.

## Installation and detection

The default directory is `$XDG_STATE_HOME/codebun/codegraph`, falling back to `~/.local/state/codebun/codegraph`. The installer queries the [latest stable release](https://api.github.com/repos/colbymchenry/codegraph/releases/latest), validates its version and selects `codegraph-{linux,darwin}-{x64,arm64}.tar.gz`. Native Windows reports `unsupported` for managed installation. WSL uses the Linux bundle. A usable executable on `PATH` can still be detected.

1. Require the exact official repository, tag and asset name in the URL and a SHA-256 in GitHub's `digest` field. Reject missing digests. Limits are 1 MiB for metadata, 256 MiB for the archive, 512 MiB extracted and 20,000 entries. The installation deadline is five minutes.
2. Stream with backpressure and incremental hashing. Published size, bytes received and any `Content-Length` must agree. Extract into a private staging directory. Validate tar header checksums, names, top-level directory, size limits and gzip/tar endings. Accept regular ustar files and directories. Reject links, traversal, special entries and unknown tar extensions.
3. Run only `--version` with telemetry and update checks disabled. Require the release version. Each probe has ten seconds and 4 KiB per output stream.
4. Record version, tag, asset, URL, SHA-256 and installation time in `install.json`. Publish under `versions/<version>-<uuid>` by atomically switching the `current` link. Failure or cancellation cleans up staging and unpublished versions. Updates retain earlier published versions for running sessions and leave user symlinks and `PATH` untouched.

Detection checks the managed bundle first, then `Bun.which("codegraph")`. It checks executable access and `--version`, caching successes by inode, device, size, timestamps and mode. Reading status never installs, downloads or initializes anything.

## Indexing and MCP by root

Indexing requires an explicit action. The adapter runs an argument vector directly.

| Database at the selected root | Command |
| --- | --- |
| Missing, empty or confirmed by a read-only query to lack `nodes` | `codegraph init <root> --yes` |
| Incomplete, including older indexes without a completion marker, or unreadable schema in a recoverable database | `codegraph index <root> --quiet` |
| Complete | `codegraph sync <root> --quiet` |

A schema read error differs from a missing schema. Damaged SQLite needs a rebuild, while initialization could just report that the project already exists. Normal refreshes avoid a rebuild. Recovery avoids prompts on zero symbols. The timeout is ten minutes. Both streams are drained with 64 KiB retained per stream. Cancellation terminates the POSIX process group and waits for exit.

For `init` and `index`, the adapter sets `CODEGRAPH_NO_WATCH=0` and `CODEGRAPH_FORCE_WATCH=1` to prevent the post-init offer to install Git hooks when watching is disabled, including on WSL. The MCP server does not receive those overrides.

Initialization creates `.codegraph/codegraph.db` and `.codegraph/.gitignore`. The latter can appear as a new file in Git. The root ignore file, agent instructions and settings are unchanged. Initialization keeps existing custom tables and configuration. Failure leaves the directory intact because another process may be using it. Explicitly retry to recover a partial index.

**Foreign files require manual recovery.** The adapter preserves files raising `SQLITE_NOTADB` and nonempty files shorter than a SQLite header. It skips the CLI and automatic repair. Stop MCP clients and the daemon, save the rejected database and any `-wal` and `-shm` files elsewhere and keep your configuration in `.codegraph`. With the default database path free, initialize again. CodeBun never moves or deletes the rejected file for you.

Readiness requires a read-only check of the SQLite database at **this exact root**, a `nodes` table and `project_metadata.index_state = 'complete'`. An empty directory, corrupt or partial database, or index in a parent folder cannot enable MCP. Refresh legacy indexes explicitly. The adapter rejects symlinks for the directory and database, the home directory, filesystem root and relative paths.

When enabled and ready, `prepare()` adds the following server to each session.

```json
{
  "codegraph": {
    "type": "stdio",
    "command": "/absolute/version/path/bin/codegraph",
    "args": ["serve", "--mcp", "--path", "/active/working/root"],
    "env": {
      "CODEGRAPH_TELEMETRY": "0",
      "CODEGRAPH_NO_UPDATE_CHECK": "1",
      "DO_NOT_TRACK": "1",
      "CODEGRAPH_DIR": ".codegraph",
      "CODEGRAPH_DAEMON_INTERNAL": "",
      "CODEGRAPH_NO_DAEMON": "0",
      "NO_COLOR": "1"
    }
  }
}
```

The root is `options.cwd`. Using `originCwd` would query the original checkout for a worktree. Each worktree needs its own index. Setting `CODEGRAPH_DIR=.codegraph` prevents inherited overrides such as `.codegraph-wsl`. The default daemon allows concurrent sessions on one project. Direct mode permits only one writer per root. CodeGraph manages the processes and idle timeout. With watching disabled, update explicitly via sync or index. CodeBun adds no hooks to override this policy.

A normal `sync` keeps the daemon serving open sessions. **Rebuild index** uses `index`, which stops the verified daemon, recreates the database and refuses queries during the rebuild. Existing MCP clients can remain degraded afterward. Restart them to reconnect to the shared daemon.

Existing MCP settings take precedence. The adapter checks session servers, global Codex TOML and project layers up to the Git root, global and project Claude settings, Cursor and Antigravity. It recognizes the name `codegraph`, native executable, JS launcher and npm package, including aliases. Invalid or unreadable configuration blocks optional injection. Other servers, roots, model and permissions stay intact.

**Access boundary.** `--path` selects the default project and takes precedence over `rootUri`. The `codegraph_explore` tool accepts `projectPath` and can query another index accessible to its process. The host and runtime remain responsible for workspace authorization. CodeBun leaves the server's default advertised tools unchanged.

## Tests

Run `bun test tests/codegraph.test.ts`. The optional Linux x64 test checks SHA-256 before running the supplied official bundle and downloads nothing.

```sh
CODEBUN_TEST_CODEGRAPH_BUNDLE=/tmp/codegraph-linux-x64.tar.gz bun test tests/codegraph-official.test.ts
```
