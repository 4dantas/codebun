# codebun-ui

CodeBun's desktop interface is a native GPUI app in Rust (gpui-kit / gpui-component). It uses Wayland or X11 on Linux, AppKit and Metal on macOS, and Win32 and Direct3D on Windows. The Bun host (`desktop/src/host`) starts it and exchanges JSON over stdin and stdout.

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

## Choosing a space, project or folder

Every control that picks a settings level, space, project or folder uses `ScopeSelect` from `src/design/scope_select.rs`: a field with the icon, the level and its name, and a list that describes each choice. List levels from the widest to the narrowest: **Global**, **Space**, **Project**, **Session**. Names and the shared **Applies to** label come from `src/shell/scope_choices.rs`. The space switcher in the sidebar has extra commands in its menu and shares only the field (`select_trigger`).

## Build

Run Cargo from `desktop/native` with Rust 1.100 or newer and the native toolchain for the target.

| System | Build requirements | Window smoke requirements |
| --- | --- | --- |
| Linux | C compiler, fontconfig, FreeType, XCB and xkbcommon-x11 development libraries | Wayland or X11 session with a Vulkan driver, including Mesa software rendering |
| macOS | Xcode with clang, the macOS SDK and the Metal toolchain (`metal` and `metallib`) | Graphical session with Metal support and Accessibility for the [window control check](../../docs/releasing.md#desktop-validation) |
| Windows | MSVC C++ tools and the Windows SDK with `rc.exe`. Release builds also need `fxc.exe` from the SDK. Set `GPUI_FXC_PATH` to its absolute path if GPUI cannot locate it. | Interactive desktop session with Direct3D 11 support |

```sh
cargo build --locked
cargo build --locked --release
cargo test --locked
```

The binary is `target/debug/codebun-ui` or `target/release/codebun-ui`, with `.exe` on Windows. Run `codebun-ui --version` to check that the binary loads without a graphical session. Start the interface through the Bun host.

For Windows packaging, use `cargo build --locked --release --features windows-launcher`. The bundler expects `codebun-launcher.exe` next to `codebun-ui.exe` and places the graphical launcher at the root of the package as `CodeBun.exe`.

The browser panel uses a locally installed Chrome or Chromium browser and its own profile. With a browser installed, run `cargo test --locked chrome_answers_devtools_commands_and_releases_its_profile -- --ignored` to exercise the DevTools pipe and profile release.

Audio and video open in the chat preview and Files using the same local Chrome or Chromium installation. Playback starts on demand. The player reads the selected file in bounded chunks through the browser pipe and stops when the preview leaves the screen. Supported extensions include WAV, MP3, Ogg, FLAC, M4A, MP4 and WebM. Codec support depends on the installed browser.

On Linux, the local build script also supports shared artifacts across worktrees.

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

The UI uses `CODEBUN_UI_ASSETS` first, then an `assets` directory beside the executable, then the source directory recorded by Cargo.

The native icon resolver follows `iconPacks.active` from the host snapshot. It loads normal and
active Solar drawings from `assets/icon-packs/solar.json`, keeping the default SVG path when a
glyph has no Solar mapping. Provider marks and the CodeBun logo use their own assets.
The Extensions screen embeds `assets/icon-packs/solar-preview.json` in the binary.
`bun run icons` from `desktop/` generates both Solar catalogs and the attribution in
`assets/icons/LICENSES.txt`. The desktop bundle ships these files in `Resources/app/native/assets`.

## Linux screenshot and memory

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

### Visual comparisons on Linux

Run `python3 -B scripts/visual.py /path/to/references -- --state /path/to/state.json` from this directory. Name each reference PNG after the requested logical window size, for example `chat-1280x800.png`. Use the same build settings, fonts, rendering backend and a static replay state without live timers when recording and comparing. Without an explicit state the native capture uses the local benchmark fixture described in [bench/README.md](bench/README.md).

The comparison includes alpha, fails on dimension mismatches and accepts zero changed pixels by default. Use `--max-different-pixels` for an explicit absolute tolerance. Set `CODEBUN_EVIDENCE_DIR` to retain captures, differences and the text report. With no evidence directory, a mismatch leaves the temporary images available at the printed paths. The script requires ImageMagick and the screenshot prerequisites above.
