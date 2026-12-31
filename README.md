<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/codebun-logo.svg">
    <img src="assets/brand/variants/codebun-logo-light.svg" alt="CodeBun" width="320">
  </picture>
</p>

# Install CodeBun

```sh
curl -fsSL https://github.com/4dantas/codebun/raw/main/install.sh | sh
```

Run `cbun` in your project folder to open CodeBun, or launch it from the app menu. If your shell can't find `cbun`, run `~/.local/bin/cbun`.

## Technical details

CodeBun is a native desktop workspace built with Bun and Rust. It coordinates coding agents, isolates parallel edits in Git worktrees and lets you review changes before merging.

- **Installation** requires `curl`, `tar` and `sha256sum` on Linux x64 or `curl`, `ditto` and `shasum` on Apple Silicon with a macOS release available. The installer verifies the downloads against the release's `SHA256SUMS`.
- **Desktop** includes its runtime and installs in `~/.local/share/codebun/desktop` on Linux or `~/Applications/CodeBun.app` on Mac. On Windows x64, extract the complete release ZIP and open `CodeBun.exe`.
- **Commands** live in `~/.local/bin`. The Linux installer also provides `cb doctor` to check which agents CodeBun can find.
- **Git 2.40+** is required for delegates that edit files.

<p align="center">
  <a href="https://github.com/4dantas/codebun/actions/workflows/check.yml"><img src="https://github.com/4dantas/codebun/actions/workflows/check.yml/badge.svg" alt="Check"></a>
  <a href="https://github.com/4dantas/codebun/releases"><img src="https://img.shields.io/github/v/release/4dantas/codebun?include_prereleases&sort=semver" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

## Why CodeBun?

| Scattered agent terminals | CodeBun |
| --- | --- |
| Lost context on model switches | Seamless context handoffs between turns |
| Parallel edits colliding on your branch | Isolated Git worktrees + safe 3-way merge |
| Agents grading their own code | Independent review (prefers another engine) |
| Extra fees or token proxies | Your existing CLIs—zero proxy, zero markup |
| Heavy tabs and split windows | One native Bun + Rust workspace |

## How it works

```mermaid
flowchart LR
    User --> Lead
    Lead --> Worktrees[Parallel worktrees]
    Worktrees --> Review[Independent review]
    Review --> Merge[3-way merge]
```

1. **Lead & hand off:** Start with any connected local CLI; switch leads mid-thread while delegates keep running.
2. **Smart routing & worktrees:** Route by fit, cost and quota (escalating on eligible failures) in isolated worktrees—never stashing your branch.
3. **Independent review & merge:** Non-empty delegate diffs trigger a fresh review (preferring another engine) before a backed-up 3-way merge.

## Built into one workspace

- **Your accounts, zero markup:** Local agent CLIs directly under your logins, plus concurrent `/usage` quota checks with zero inference.
- **Modes + Ultracode:** `Plan` (analyze, blocks delegated edits), `Auto` (single task), `Goal` (runs until evidence with no open delegates), and `Ultracode` for max reasoning.
- **All-in-one native app:** Editor, diffs, terminal, Docker/Podman containers, web preview, AI whiteboard, voice dictation and call attendant.
- **Phone remote (LAN):** QR pairing with an ephemeral 256-bit token—no cloud relay.
- **Actions & extensions:** `.codebun/actions.json` worktree hooks, skills, plugins, and MCP import (`mcpServers` / VS Code `servers`).

## Trade-offs & security

- Permission prompts are bypassed so parallel tasks never stall.
- Worktrees isolate file edits—not shell or MCP commands—and the lead edits your tree directly. Use trusted repos.
- Cross-engine review is preferred when another eligible engine is connected; state stays local in SQLite (`~/.local/state/codebun`).
- CodeBun is in early development. Minor releases can introduce breaking changes.

## Desktop compatibility

| System | Status |
| --- | --- |
| Linux | Tested · supports Wayland and X11 |
| macOS | Validation in progress |
| Windows | Validation in progress |

## Requirements

| | Version | Why |
|---|---|---|
| Linux | Wayland or X11 | The desktop app |
| [Git](https://git-scm.com) | 2.40+ | Worktrees for delegated edits |
| [Bun](https://bun.sh) | 1.4.3+ | Builds CodeBun from source |
| [Rust](https://rustup.rs) | stable | Builds the native interface from source |
| At least one agent CLI | — | `codex`, `claude`, `agy`, `cursor-agent`, `opencode`, `qwen` or `kimi`, installed and signed in |

Building the interface on Debian or Ubuntu also needs `libfontconfig1-dev libfreetype-dev libxcb1-dev libxkbcommon-x11-dev` (on Fedora: `fontconfig-devel freetype-devel libxcb-devel libxkbcommon-x11-devel`). `desktop:build` compiles it through `desktop/native/scripts/build.sh`, which needs a systemd user session and `flock`. Without them, compile with Cargo and bundle the result:

```sh
cargo build --release --locked --manifest-path desktop/native/Cargo.toml
bun desktop/scripts/bundle.ts --ui=desktop/native/target/release/codebun-ui
```

<a name="install"></a>

## Manual installation

### From source

```sh
git clone https://github.com/4dantas/codebun.git
cd codebun
bun install --frozen-lockfile
(cd desktop && bun install --frozen-lockfile)

bun run build && bun run install:local       # the `cb` command, in ~/.local/bin
bun run desktop:build && bun run desktop:install   # the desktop app and its menu entry
```

Check that CodeBun finds your agents:

```sh
cb doctor
cb login claude    # or codex, antigravity, cursor, if one is signed out
```

### From a release

See [GitHub Releases](https://github.com/4dantas/codebun/releases) for available downloads and `SHA256SUMS`. The [desktop packaging guide](docs/releasing.md#desktop-validation) lists the Mac, Windows and Linux archive names and launchers.

```sh
sha256sum --check --ignore-missing SHA256SUMS
install -m 0755 cb-linux-x64 ~/.local/bin/cb
```

The desktop bundle installs from a checkout of the same version tag, which skips compiling the interface:

```sh
tar -xzf CodeBun-linux-x64.tar.gz
bun run desktop:install --build="$PWD/CodeBun"
```

### Uninstall

Run `bun run desktop:install --uninstall` for the desktop app. After the one-command install, remove `~/.local/share/codebun/desktop`, `~/.local/bin/cbun`, `~/.local/share/applications/codebun.desktop` and `~/.local/share/icons/hicolor/256x256/apps/codebun.png` instead. For the command, remove `~/.local/bin/cb`, `~/.local/bin/codebun-cli` and `~/.local/bin/cb.previous`. Your conversations stay in `~/.local/state/codebun`.

## Quick start

1. Open CodeBun from the app menu, or run `cbun` inside a project folder.
2. Pick an agent and a mode beside the composer: **Auto** runs one task, **Plan** only plans, **Goal** keeps working until the objective is done.
3. Ask for something. Type `/` to see every command; `/help` lists them all.
4. When a delegate finishes, open its changes, read the review and apply what you want to keep.

## Agent connections

| Agent | How CodeBun talks to it | Sign-in |
|---|---|---|
| ✓ Codex | `codex app-server` over stdio | `codex login` |
| ✓ Claude Code | Official Agent SDK with the installed `claude` | `claude auth login` |
| ✓ Antigravity | `agy acp` | `agy acp --login` |
| ✓ Cursor | `cursor-agent acp` | `cursor-agent login` |
| ✓ OpenCode | `opencode acp` | `opencode auth login` |
| ✓ Qwen Code | `qwen --acp` | Run `qwen` and enter `/auth` |
| ✓ Kimi Code | `kimi acp` | `kimi login` |

Install each CLI from its vendor, sign in and choose **Connect** in **Extensions → Agents**. See [native agents](docs/reference.md#native-agents) for installation and switching commands.

## Documentation

| Read | To learn |
|---|---|
| [Using CodeBun](docs/usage.md) | Chat commands, modes, delegation, review, state and recovery |
| [Interface](docs/interface.md) | Screens and keyboard shortcuts (Portuguese) |
| [Architecture](docs/architecture.md) | Layers, processes and how they talk |
| [Extending](docs/extending.md) | Adding an agent, a tool, a command or a theme |
| [Desktop](desktop/README.md) · [Native interface](desktop/native/README.md) | The Bun host and the Rust desktop app (built with [GPUI](https://github.com/zed-industries/zed/tree/main/crates/gpui)) |
| [Copiloto](docs/computer-control.md) | How to give an agent permission to use your screens, mouse and keyboard, and which actions always ask |
| [Autopiloto](docs/autopilot.md) | How an agent gets a screen of its own on this computer, and how to watch it or take control |

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); it covers the setup, the checks a pull request must pass and how releases are made. Please follow the [code of conduct](CODE_OF_CONDUCT.md), and report security issues privately as described in [SECURITY.md](SECURITY.md).

### Local code quality

Install the [Qlty CLI](https://docs.qlty.sh/cli/quickstart) and run these commands from the repository root. The CLI uses the checked-in [Qlty configuration](.qlty/qlty.toml).

| Command | Scope |
| --- | --- |
| `bun run quality` | Code smells and duplication on the current branch relative to its base |
| `bun run quality src/adapters/mcp` | Findings within a specific path |
| `bun run quality --all` | Repository-wide scan, including duplication across modules |
| `bun run quality:metrics` | The 20 files with the highest cognitive complexity |

The scan flags functions with five or more parameters. Group related arguments into a named type when the project owns the signature. GPUI fixes the signatures of its Rust traits, so implementations such as `CompletionProvider::completions` can trigger this rule. Keep those signatures compatible with GPUI.

Use `--include-tests` with `bun run quality --all` to include test files. Review similar code before extracting a helper. Translations and themes often share a structure by design.

## License

[Apache License 2.0](LICENSE).
