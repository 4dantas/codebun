# Project rules

These rules apply to every change in this repository, by people and by agents. `tests/clean-code-guards.test.ts` and `tests/legacy-guards.test.ts` enforce the parts a machine can check; a change that breaks them is not done.

## Names say what things are

- Names replace comments. If code needs a comment to be understood, rename or extract until it does not.
- Functions and methods are verb phrases that say what they do: `readFileCheckpoint`, `merge_background_sessions`, `abbreviate_home`. Not `run`, `handle`, `process`, `do`, `tick`.
- Booleans and predicates read as questions: `isActive`, `hasGitHubCli`, `didWorktreeFinishFail`, `should_reload`.
- Types, fields and files are nouns for what they hold: `SidebarSnapshot`, `pendingSettings`, `run-reporting-errors.ts`, `git/repository.rs`.
- No abbreviations or single letters outside one-line closures: `locale`, not `l` or `pt`; `theme`, not `t`; `inventory`, not `inv`. Framework conventions stay (`cx`, `window`).
- No generic names in a scope longer than a few lines: `data`, `info`, `item`, `value`, `result`, `out`, `tmp`, `stuff`. Say what it is.
- Magic numbers become named constants: `MAX_RECENT_WORKSPACE_ROWS`, `BRACKET_SEARCH_BYTES`.
- Parameters name their role: `conversationId`, not `id` when there are several ids around.

## No comments

- Do not write comments: no explanations, `TODO`, `FIXME`, `SAFETY`, `NOTE`, `ponytail:`, banners, commented-out code or doc comments.
- Only functional directives stay: shebangs, `@ts-expect-error`, `/// <reference>`, `/* @__PURE__ */`, `# shellcheck disable=…`, and Python docstrings that `argparse` or `doctest` read.
- Why a change exists goes in the commit message body, not in the code.

## Small units

- A function does one thing at one level of abstraction. Past about 40 lines, extract named steps.
- A file covers one subject. No production file passes 1200 lines; split it by responsibility into a folder of modules.
- More than about four parameters means a missing type: group them in a named struct or object.
- Delete dead code instead of keeping it "for later". Reuse the helper that already exists before writing a new one.

## Contracts

- A contract is anything another process, file or user reads: the Rust↔Bun protocol (`desktop/src/contracts/protocol.ts`, `document-commands.ts`, `desktop/native/src/**`), the remote page protocol, SQLite tables and columns, preference keys, JSON written to disk, MCP tools and fields, CLI flags, `CODEBUN_*` variables.
- Rename a contract on both sides in the same commit.
- Persisted names need a migration that keeps the user's data, with a test that opens the old format. Old names stay readable when the new one is missing.
- MCP tool names that agents already use in prompts (`spawn_agent`, `wait_agent`, `review_changes`, …) do not change.

## Refactors change no behaviour

- A refactor keeps behaviour and user-visible text identical. Compare string literals and serialized fields before and after.
- Behaviour changes go in their own `feat` or `fix` commit, never inside a `refactor` commit.
- Commit only the files you changed; never sweep unrelated work in with `git add -A`.

## Documentation

- Keep only documentation about how the project is today: `README.md`, `docs/architecture.md`, `docs/glossary.md`, subsystem references in `docs/`, and folder READMEs.
- Documents describe the project, not the conversation that produced it: no dates, rounds, measurements of a session, "as discussed", research notes, audits or history.
- Investigation notes, research and session logs stay outside the repository (in `/tmp` or in the task result). Do not add `docs/history/`, `NOTES.md`, audit or research files.
- Docs cite only paths that exist.

## Commits

English [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <imperative lowercase subject>`, body explaining why.
