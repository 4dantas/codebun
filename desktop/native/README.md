# codebun-ui

CodeBun's desktop interface: a native GPUI app in Rust (gpui-kit / gpui-component). Linux only (Wayland, X11). It is started by the Bun host (`desktop/src/host`) and holds no agent state.

```
src/            app, shell and shared pieces
src/screens/    one module per screen or panel
src/conversation/chat/       transcript, markdown, side preview
src/conversation/agent/      call, dictation, search, message actions, checkpoint review
src/conversation/composer/   input, context, model menu
src/conversation/sessions/   session sidebar
assets/         theme, fonts, icons, art, avatars
scripts/        build, screenshot and measurement
bench/          measurement fixtures (see bench/README.md)
```

## Build

```bash
scripts/build.sh           # debug build → .out/codebun-ui
scripts/build.sh release   # optimized → .out/codebun-ui-release
scripts/build.sh test      # unit tests
```

The script uses the system toolchain in `/usr/bin` under a memory cap, and shares intermediate artifacts across worktrees in `~/.cache/codebun-native/target` (override with `CARGO_BUILD_BUILD_DIR`) behind a lock.

The GPUI Fast backend is the `fast` Cargo feature. It writes the same `release/codebun-ui`, so use another target directory if you need both.

`build.rs` works around a missing `libxkbcommon-x11-devel` by symlinking the runtime `.so.0` in `OUT_DIR`.

## Assets

`assets/` next to this file, or `CODEBUN_UI_ASSETS=<dir>`:

- `themes/codebun.json`: `dark`, `typography`, `spacing` (missing keys keep the defaults in `src/design/theme.rs`)
- `fonts/*.ttf|otf`: loaded at start; otherwise system fonts
- `icons/*.svg`: served by path (`icons/name.svg`); gpui-kit's Lucide icons are the fallback

The default path is baked in from `CARGO_MANIFEST_DIR`: a binary built in a worktree looks there.

The Extensions screen embeds `assets/icon-packs/solar-preview.json` in the binary. `bun run icons`
from `desktop/` generates it from an ordered selection of Solar drawings.

## Screenshot and memory

Both run a release build in a private headless mutter (`desktop/scripts/virtual_display.py`), never on your display.

```bash
scripts/shot.sh /tmp/out.png          # [-- app args]
scripts/pss.sh                        # [-- app args]
CODEBUN_UI_SOFTWARE=1 scripts/pss.sh  # lavapipe (the default for shot.sh)
CODEBUN_UI_X11=1 scripts/pss.sh       # XWayland instead of Wayland
```

`shot.sh` always uses XWayland + `import -window`: mutter has no wlroots screencopy, so `grim` cannot capture it. It renders in software unless `CODEBUN_UI_SOFTWARE=0`, because with the Intel Vulkan driver on XWayland the X11 read lags behind the screen. The PNG is the X window, including the client-side shadow margin. `CODEBUN_UI_SIZE=WxH` sets the logical window size. `CODEBUN_UI_VIEW`, `CODEBUN_UI_PANEL`, `CODEBUN_UI_INSPECTOR=1`, `CODEBUN_UI_PALETTE=1` and `CODEBUN_UI_PREVIEW=<path>[,<path>…]` (files in the preview beside the chat) open the window in that state.

`scripts/redraw.py` checks that an update reaches the screen with no input; `--help` lists its options.

PSS from `smaps_rollup` does not include GPU buffers held by the kernel driver.
