# Autopiloto screen

This folder builds the machine an agent uses when it needs a screen of its own. `Containerfile` is the image: a minimal Debian with a virtual X11 display, a window manager, Chromium and the guest program. `guest/` is the guest program in Rust. It is the first process of the container, draws nothing, and talks to the CodeBun host over its standard input and output. There is no network port and no `podman exec`, which a krun microVM does not support.

## Channel

Both directions carry frames: one byte of kind, four bytes of stream number, four bytes of payload length (both big endian), then the payload. The types are in `desktop/src/contracts/autopilot-channel.ts`.

| Kind | Name | Payload |
|---|---|---|
| 0 | `control` | One JSON message on stream 0: `GuestRequest` with an `id` from the host, `GuestMessage` from the guest |
| 1 | `open` | JSON target of a new stream |
| 2 | `opened` | Empty. The other side accepted the stream |
| 3 | `data` | Bytes of the stream |
| 4 | `end` | Empty for a normal end of this direction, or a UTF-8 reason when the stream failed, which closes both directions |
| 5 | `credit` | Four bytes: how many more bytes the sender of `data` may send on this stream |

The guest opens odd streams and the host opens even ones. Each direction of a stream starts with 256 KiB of credit, so a slow reader never fills the memory of the other side. Control messages need no credit. A frame above 8 MiB is an error that ends the machine.

- A guest stream `{"target":"tcp","host","port"}` is a connection of a program in the machine. The guest runs a SOCKS5 server on `127.0.0.1:1080`, and the machine has no other network. The host decides whether the destination is allowed.
- A host stream `{"target":"import"}` carries a tar archive that the guest unpacks into `/home/agent/project`.
- A host stream `{"target":"export","path"}` asks for the bytes of one regular file.

## Users in the machine

| User | Runs |
|---|---|
| `root` | The guest program and the X11 server |
| `browser` | Chromium, controlled through its debugging pipe, which only the guest program holds |
| `agent` | Commands of the agent |

Chromium and the guest hold trusted X11 credentials. The agent receives its own untrusted X11 credential in `/home/agent/.Xauthority`, with mode 0600 and owner UID 1000. Commands can open windows on the same desktop without access to trusted clients' windows or input.

## Build and launch

Build the image from the repository root. The base image digests identify multi-platform indexes for Linux amd64 and arm64.

```sh
podman build --layers -t localhost/codebun-guest-autopilot -f desktop/autopilot/Containerfile desktop/autopilot
```

The host stages the build context from `autopilotRecipe` in `recipe.ts` and appends `guestLaunchArguments` to its `podman run` command. The host should attach binary stdin and stdout and keep stderr separate. `KRUN_RUNTIME` is the path of the krun runtime on the host.

```sh
podman --runtime "$KRUN_RUNTIME" run -i --rm --timeout 80 \
  --name codebun-guest-autopilot --network none --read-only \
  --cap-drop=all --cap-add=setuid,setgid,kill,chown,dac_override \
  --security-opt=no-new-privileges \
  --annotation krun.ram_mib=2048 --annotation krun.cpus=2 \
  --tmpfs /tmp:rw,nodev,nosuid,size=256m,mode=1777 \
  --tmpfs /home:rw,nodev,nosuid,size=768m,mode=0755 \
  --tmpfs /run:rw,nodev,nosuid,size=64m,mode=0755 \
  --tmpfs /var/lib/xkb:rw,nodev,nosuid,size=8m,mode=0755 \
  localhost/codebun-guest-autopilot
```

Keep Podman's default `--read-only-tmpfs` setting. With crun 1.28 and libkrun, disabling it can prevent opening `/dev/kvm` when the root is read-only. The guest reads stdin sequentially.

The tmpfs mounts hold the desktop socket and temporary files, user homes, guest runtime files and compiled XKB keymaps. Chromium uses its user-namespace sandbox with `no-new-privileges`. It writes to `/home/browser/profile` under UID and GID 1001. For a persistent Podman volume, add `--volume PROFILE_VOLUME:/home/browser/profile`. Use one profile per running VM. The guest sets the mounted profile directory to mode 0700 and removes Chromium's stale singleton locks at startup. Chromium suppresses the crash-restore prompt.

The guest sends `ready` after Xvfb and Openbox initialize. Chromium starts on the first `open`. On `shutdown`, the guest requests `Browser.close`, waits up to two seconds, synchronizes the filesystems and replies before exit. Closing stdin also stops the guest. If forced termination is necessary, use `podman kill` on the named container.

## Desktop and browser behavior

- The 1280×800 screen uses XShm for JPEG capture. `watch` sends an initial frame and then sends changed frames as XDamage reports them, with at most one watch frame waiting for stdout. The unchanged-screen check compares against the last explicit `screenshot` and uses the Copiloto thresholds. X11 pointer input is used for the optional touch hint.
- `text` uses the X11 UTF-8 clipboard for arbitrary Unicode. Only the program whose window was active when the text was sent receives it, and the guest forgets it three seconds later. A program that closes in the middle of a paste loses only its own paste. Openbox has window-management bindings only.
- `page` lists in `visibleOrigins` the origin of every visible page, with or without focus. A page that does not answer, such as one with an open dialog, counts as `null`. `embeddedOrigins` lists the origins of the frames inside those pages.
- The guest continues publishing watch frames while an `open` request waits for the document. At the load deadline it reports the visible page. Chromium network failures include the `net::ERR_*` code in `detail`.
- Foreground commands use the requested timeout. Background commands report startup immediately, drain their output, and keep running until they finish or the VM stops.
- Chromium uses a private debugging pipe. Its managed policy blocks extensions and the forbidden URL schemes, disables password saving and opens new tabs empty. The suggestion list of the address bar is the only `chrome://` page allowed. A policy that disables the developer tools would also close the private pipe, so they stay enabled in the policy, and an empty frontend with its URL schemes blocked keeps them unusable.
- Secret operations require the focused browser, an exact origin match, a secure context such as HTTPS, and a unique visible, editable input in the main document. Loopback HTTP qualifies as a secure context for local fixtures. The guest pauses screenshots, watch and input dispatch and holds new `run` requests. It stops every agent process before writing the secret so graphical clients cannot act during submission. If the agent cannot be stopped within one second, the guest rejects the request. A surviving field is cleared before the agent resumes. The value is never drawn in the field, and the field is marked to be left out of form restoration and Chromium keeps no back-forward cache, so going back does not show the value. If the address of any tab contains the value, the guest opens a blank page there, clears its navigation history, waits for the address bar to be drawn again and reports a failure. An earlier history entry with the value is only cleared. This includes a tab that is still loading, because its address bar already shows where it goes. Each later screenshot checks the open tabs again, so a slow page cannot show the value afterwards. Chromium saves no browsing history. If cleanup cannot be confirmed, the guest stops the VM with the agent still frozen. Use secret filling on the intended site, which receives the submitted value and controls what its subsequent pages display.
- Imports accept regular files and directories from uncompressed tar archives, including USTAR paths, GNU long names and per-entry PAX paths. The guest validates and stages the archive before merging it into the project's directory. Exports accept relative project paths or absolute paths under `/home/agent` or `/tmp`. The target must be a regular file readable as `agent`, at most 100 MB. Relative symlinks must stay under the selected base directory.

## Tests

```sh
cargo test --locked --manifest-path desktop/autopilot/guest/Cargo.toml
bun test desktop/autopilot/tests/recipe.test.ts
AUTOPILOT_KRUN_RUNTIME="$KRUN_RUNTIME" \
  bun desktop/autopilot/tests/smoke.ts localhost/codebun-guest-autopilot
```

The smoke test launches one VM at a time and serves a loopback fixture through the channel's SOCKS5 relay. It reports boot time, host RSS, screenshot latency and watch throughput. It checks an agent window, navigation during an incomplete page load, background processes, and cookie persistence across graceful and forced stops. The password fixture compares a digest, checks that capture and agent processes stay suspended during submission, and scans the outgoing channel for the original value. A temporary volume is mounted by default. Set `AUTOPILOT_BROWSER_VOLUME` to use an existing test volume.
