# Contributing to CodeBun

Thanks for helping. This guide covers how to report a problem, how to send a change and what happens after it is merged.

## Ways to help

- **Report a bug** with the [bug form](https://github.com/4dantas/codebun/issues/new?template=bug_report.yml). Include `cb --version`, the agent and its version, and the steps that reproduce it.
- **Suggest a feature** with the [feature form](https://github.com/4dantas/codebun/issues/new?template=feature_request.yml). Describe the problem before the solution.
- **Ask a question** in [Discussions](https://github.com/4dantas/codebun/discussions).
- **Send a pull request.** For anything larger than a small fix, open an issue first so we can agree on the approach before you spend time on it. Issues labelled `good first issue` are a good place to start.

Security problems do not go in public issues: see [SECURITY.md](SECURITY.md).

## Set up

You need the [requirements in the README](README.md#requirements). Then:

```sh
git clone https://github.com/<you>/codebun.git
cd codebun
bun install --frozen-lockfile
(cd desktop && bun install --frozen-lockfile)
desktop/native/scripts/build.sh   # compile the native interface (debug)
bun run desktop                   # open the app from the sources
```

`bun run desktop` uses the last native build, so run `build.sh` again after changing Rust code. [docs/architecture.md](docs/architecture.md) explains the layers and [docs/extending.md](docs/extending.md) where a new agent, tool, command or theme goes.

## Make a change

1. Fork the repository and create a branch from `main`: `git switch -c fix/login-retry`.
2. Keep the change focused on one thing. A refactor and a behaviour change go in separate pull requests.
3. Follow the project rules in [AGENTS.md](AGENTS.md): names that say what things are, no comments, small functions and files, contracts renamed on both sides. Tests enforce the parts a machine can check.
4. Add or update tests for what you changed.
5. Run the checks below before you push.

### Checks

The Linux `check` job runs on every pull request and push to `main`. It skips the Rust setup and tests when the diff leaves the native desktop, shared contracts, assets, Rust configuration and check workflow unchanged. It runs the full suite on release tags and whenever the base commit is unavailable.

Run the checks locally before pushing.

```sh
bun run typecheck && (cd desktop && bun run typecheck)
bun test && (cd desktop && bun test)
bun run build && ./dist/cb --version
cargo test --locked --manifest-path desktop/native/Cargo.toml
```

The scripts below talk to the real agent CLIs. The first group is read-only; the second spends model quota, so run it only when your change touches an agent integration:

```sh
bun scripts/smoke.ts --engine=codex          # also claude, antigravity
bun scripts/native-settings-smoke.ts /tmp
bun scripts/contracts.ts

bun scripts/smoke.ts --engine=claude --live
bun scripts/team-smoke.ts
bun scripts/goal-smoke.ts --live
```

## Open the pull request

- **Title** in [Conventional Commits](https://www.conventionalcommits.org/) form, because it becomes the commit message on `main`: `fix(login): retry after the browser closes`. Types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `build`, `ci`, `style`, `revert`; the scope in parentheses names the area you touched. A check enforces this.
- **Description:** what changes for the user, why, and how you tested it. Screenshots for interface changes. Fill in the template.
- Mark it as a draft while you are still working on it.

## Review and merge

1. Linux CI and the pull request title check must pass. Maintainers can [test macOS and Windows on demand](docs/releasing.md#desktop-validation).
2. A maintainer reviews. Answer comments with new commits rather than force-pushing, so the review history stays readable.
3. The maintainer squash-merges: `main` gets one commit per pull request, titled with the pull request title.
4. The maintainer adds a label (`feature`, `bug`, `documentation`, `breaking-change`) so the change lands in the right section of the release notes.

Merged changes ship in the next release. [docs/releasing.md](docs/releasing.md) describes how releases are cut and tested.

## License

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the license of the project.
