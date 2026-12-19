# Releasing

How a change goes from `main` to a published release. Only maintainers tag releases.

## Versions

CodeBun follows [Semantic Versioning](https://semver.org). While the version is `0.x`, a minor bump (`0.2.0` → `0.3.0`) may break things and a patch bump (`0.2.0` → `0.2.1`) only fixes them. Release candidates carry a suffix: `0.3.0-rc.1`.

The version lives in five files that must agree: `package.json`, `desktop/package.json`, `src/domain/version.ts`, `desktop/native/Cargo.toml` and `desktop/native/Cargo.lock`. Change them together:

```sh
bun run release:version 0.3.0-rc.1
```

`tests/release-version.test.ts` fails when they disagree, and the release workflow refuses a tag that does not match them.

## Branches and tags

- `main` is always releasable: changes arrive only through pull requests that passed CI.
- A tag `vX.Y.Z` or `vX.Y.Z-rc.N` on `main` starts [the release workflow](../.github/workflows/release.yml).
- `release/X.Y` branches exist only when a patch must ship while `main` already holds unreleased features.

## The release workflow

On a `v*` tag, `.github/workflows/release.yml`:

1. checks the tag against the versioned files;
2. runs the full CI (`check.yml`);
3. builds `cb` for Linux x64 and Linux arm64, and checks each binary reports the tag's version;
4. builds the Linux x64, macOS Apple Silicon and Windows x64 desktop bundles and checks the Mac window before starting Windows;
5. attaches the files and `SHA256SUMS` to a GitHub release with notes generated from the merged pull requests, grouped by label (`.github/release.yml`).

A tag with a suffix (`-rc.1`) becomes a published **pre-release** that testers can download. A tag without one becomes a **draft** that waits for you to publish it.

## Desktop validation

Pull requests and pushes to `main` run Linux checks. Use [Build CodeBun Desktop](../.github/workflows/desktop-build.yml) on demand before tagging a release, especially after changing window controls, packaging or installation. Select the branch in **Actions → Build CodeBun Desktop → Run workflow**, or run one of these commands with the branch you want to test.

| Platforms | Command |
| --- | --- |
| Apple Silicon (default) | `gh workflow run desktop-build.yml --ref main` |
| Apple Silicon, then Windows x64 | `gh workflow run desktop-build.yml --ref main -f macos_only=false` |

Manual runs upload Actions artifacts. Every release tag runs the full suite and rebuilds both packages from the tagged commit, even if a manual run already passed.

The [package workflow](../.github/workflows/desktop-package.yml) checks the extracted runtime, Rust executable and initial host response before uploading the ZIP. Extract the Actions artifact first to get the distribution ZIP.

| Distribution | Launch |
| --- | --- |
| `CodeBun-linux-x64.tar.gz` | `CodeBun/codebun` |
| `CodeBun-macos-arm64.zip` | `CodeBun.app` |
| `CodeBun-windows-x64.zip` | `CodeBun/CodeBun.exe` |

The [Mac window check](../desktop/tests/macos-window.swift) needs Metal and Accessibility. It verifies the order and position of the native controls and exercises minimize, restore and close. A missing capability fails the job and prevents Windows and release publication. To reproduce the check from a matching checkout on an Apple Silicon Mac, run `swift desktop/tests/macos-window.swift "$HOME/Downloads/CodeBun.app"`. Check fullscreen entry and exit, dragging and the unsaved-file dialog in Finder as well.

The [Windows window check](../desktop/tests/windows-window.py) sends Win32 caption messages to the extracted app and verifies maximize, restore, minimize and close. Run it with `python desktop/tests/windows-window.py CodeBun` from the checkout, replacing `CodeBun` with the extracted directory. On Windows x64, extract the entire ZIP and open `CodeBun.exe`. Use `CodeBun.cmd` for diagnostics. Check minimize, maximize, restore and close on the right, including the unsaved-file dialog. The Mac app lacks Developer ID signing and notarization. Windows binaries lack publisher signatures.

## Cutting a release

### 1. Prepare

- Check that CI is green on `main` and that the issues planned for the version are closed or moved.
- Make sure every merged pull request has a label, so the notes group correctly.

### 2. Release candidate

```sh
git switch main && git pull
git switch -c release/prepare-0.3.0-rc.1
bun run release:version 0.3.0-rc.1
git commit -am "chore(release): prepare 0.3.0-rc.1"
gh pr create --fill
```

After the pull request is merged:

```sh
git switch main && git pull
git tag -a v0.3.0-rc.1 -m "CodeBun 0.3.0-rc.1"
git push origin v0.3.0-rc.1
```

### 3. Test the candidate

Install the pre-release on a clean machine or account and go through the checklist. Record problems as issues with the version in the title.

- [ ] `cb --version` prints the candidate version and `cb doctor` finds the installed agents.
- [ ] The desktop app opens, lists sessions and opens a project folder.
- [ ] A conversation works with each agent you have signed in.
- [ ] A delegate edits in a worktree, the review appears and **Apply** brings the change in.
- [ ] Switching agents mid-conversation keeps the history.
- [ ] The app restarts with the previous conversations intact.
- [ ] `bun scripts/smoke.ts --engine=<agent> --live` gets `CODEBUN_OK` back from each agent you test. Write down the agents you could not test; a skipped agent does not count as passed.

Fixes go to `main` through normal pull requests. Then cut `rc.2` the same way. Repeat until a candidate passes.

### 4. Final release

Prepare `0.3.0` like a candidate (`bun run release:version 0.3.0`, pull request, merge, tag `v0.3.0`). When the workflow finishes:

1. Open the draft on the [releases page](https://github.com/4dantas/codebun/releases).
2. Add a short summary on top of the generated notes: highlights, breaking changes and what users must do.
3. Publish.

### 5. Patch releases

When `main` holds nothing unreleased, release the fix from `main` as `0.3.1`. When it already holds features for the next minor, ship the fix from a `release/0.3` branch. The first patch creates it from the minor's tag; later patches continue on it, so they keep the earlier fixes:

```sh
git switch -c release/0.3 v0.3.0                    # first patch of 0.3
git switch release/0.3 && git pull                  # any later patch
git cherry-pick <fix commit from main>
bun run release:version 0.3.1
git commit -am "chore(release): prepare 0.3.1"
git push origin release/0.3
git tag -a v0.3.1 -m "CodeBun 0.3.1" && git push origin v0.3.1
```

Fixes always land on `main` first, then get cherry-picked, so no fix is lost in the next minor.

## If a release goes wrong

- A broken tag that has not been published: delete the draft release, then the tag on GitHub and locally (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`), fix on `main` and tag again.
- A published release: never move its tag. Ship the fix as the next patch version and mark the bad release as a pre-release so it stops being "Latest".
