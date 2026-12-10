<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/codebun-logo.svg">
    <img src="assets/brand/variants/codebun-logo-light.svg" alt="CodeBun" width="320">
  </picture>
</p>

<p align="center">
  <strong>One desktop workspace for Codex, Claude Code, Antigravity and Cursor.</strong><br>
  Talk to one agent, let it delegate to the others, review every change before it lands.
</p>

<p align="center">
  <a href="https://github.com/4dantas/codebun/actions/workflows/check.yml"><img src="https://github.com/4dantas/codebun/actions/workflows/check.yml/badge.svg" alt="Check"></a>
  <a href="https://github.com/4dantas/codebun/releases"><img src="https://img.shields.io/github/v/release/4dantas/codebun?include_prereleases&sort=semver" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0"></a>
</p>

---

## What it does

- **Runs the agents you already have.** CodeBun starts the official Codex, Claude Code, Antigravity and Cursor CLIs with the account you are already signed in to. It does not proxy your credentials or change how you are billed.
- **Mixes agents in one conversation.** The agent you talk to can hand tasks to the others in parallel. Switch agents mid-conversation without losing the history.
- **Keeps changes reviewable.** Every delegate edits in its own Git worktree, and by default a second agent reviews the diff. A delegate's changes reach your project only when you apply them. Worktrees separate changes; they are not a sandbox.
- **Remembers where it stopped.** Conversations, tasks and goals live in a local SQLite database and survive restarts.

> [!NOTE]
> CodeBun is in early development (0.x). The desktop app runs on Linux (Wayland and X11). Expect breaking changes between minor versions.

## Requirements

| | Version | Why |
|---|---|---|
| Linux | Wayland or X11 | The desktop app |
| [Git](https://git-scm.com) | 2.40+ | Worktrees for delegated edits |
| [Bun](https://bun.sh) | 1.4.3+ | Builds and runs CodeBun |
| [Rust](https://rustup.rs) | stable | Builds the native interface from source |
| At least one agent CLI | — | `codex`, `claude`, `agy` or `cursor-agent`, installed and signed in |

Building the interface on Debian or Ubuntu also needs `libfontconfig1-dev libfreetype-dev libxcb1-dev libxkbcommon-x11-dev` (on Fedora: `fontconfig-devel freetype-devel libxcb-devel libxkbcommon-x11-devel`). `desktop:build` compiles it through `desktop/native/scripts/build.sh`, which needs a systemd user session and `flock`. Without them, compile with Cargo and bundle the result:

```sh
cargo build --release --locked --manifest-path desktop/native/Cargo.toml
bun desktop/scripts/bundle.ts --ui=desktop/native/target/release/codebun-ui
```

## Install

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

Each [release](https://github.com/4dantas/codebun/releases) has `cb` binaries for Linux x64, Linux arm64 and macOS arm64, a Linux desktop bundle and `SHA256SUMS`.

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

Run `bun run desktop:install --uninstall` for the desktop app. For the command, remove `~/.local/bin/cb`, `~/.local/bin/codebun-cli` and `~/.local/bin/cb.previous`. Your conversations stay in `~/.local/state/codebun`.

## Quick start

1. Open CodeBun from the app menu, or run `cbun` inside a project folder.
2. Pick an agent and a mode beside the composer: **Auto** runs one task, **Plan** only plans, **Goal** keeps working until the objective is done.
3. Ask for something. Type `/` to see every command; `/help` lists them all.
4. When a delegate finishes, open its changes, read the review and apply what you want to keep.

## Supported agents

| Agent | How CodeBun talks to it | Sign-in |
|---|---|---|
| Codex | `codex app-server` over stdio | `codex login` |
| Claude Code | Official Agent SDK with the installed `claude` | `claude auth login` |
| Antigravity | `agy acp` | `agy acp --login` |
| Cursor | `cursor-agent acp` | `cursor-agent login` |

Install each CLI from its vendor. CodeBun runs them unchanged.

## Documentation

| Read | To learn |
|---|---|
| [Using CodeBun](docs/usage.md) | Chat commands, modes, delegation, review, state and recovery |
| [Interface](docs/interface.md) | Screens and keyboard shortcuts (Portuguese) |
| [Architecture](docs/architecture.md) | Layers, processes and how they talk |
| [Extending](docs/extending.md) | Adding an agent, a tool, a command or a theme |
| [Desktop](desktop/README.md) · [Native interface](desktop/native/README.md) | The Bun host and the Rust GPUI app |

## Contributing

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); it covers the setup, the checks a pull request must pass and how releases are made. Please follow the [code of conduct](CODE_OF_CONDUCT.md), and report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
