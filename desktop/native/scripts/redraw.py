#!/usr/bin/env python3
import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import subprocess
import sys
import time

UPDATE_COUNT, UPDATE_INTERVAL_SECONDS, INITIAL_REPLAY_DELAY_SECONDS = 6, 3.0, 5.0
MILLISECONDS_PER_SECOND = 1000
SOURCE_PUSHES_BETWEEN_UPDATES = 30
SECOND_PUSH_OFFSET = 15
SCREEN_SAMPLE_DELAY_SECONDS = 2
PIXEL_SIGNATURE_LENGTH = 10


def capture_composited_frames(latest_frame_path):
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gio, GLib, Gst
    Gst.init(None)
    bus = Gio.bus_get_sync(Gio.BusType.SESSION)
    service = "org.gnome.Mutter.ScreenCast"

    def call_screencast_service(path, interface, method, options=None):
        return bus.call_sync(service, path, interface, method, options, None, 0, 5000, None)

    session = call_screencast_service("/org/gnome/Mutter/ScreenCast", service, "CreateSession",
                   GLib.Variant("(a{sv})", ({},))).unpack()[0]
    stream = call_screencast_service(session, service + ".Session", "RecordMonitor",
                  GLib.Variant("(sa{sv})", ("Meta-0", {}))).unpack()[0]
    loop, pipewire_node_ids = GLib.MainLoop(), []

    def on_pipewire_stream_added(*signal_arguments):
        parameters = signal_arguments[-1]
        pipewire_node_ids.append(parameters.unpack()[0])
        loop.quit()

    bus.signal_subscribe(None, service + ".Stream", "PipeWireStreamAdded", stream, None, 0,
                         on_pipewire_stream_added)
    call_screencast_service(session, service + ".Session", "Start")
    loop.run()
    pipeline = Gst.parse_launch(
        f"pipewiresrc path={pipewire_node_ids[0]} always-copy=true ! videoconvert ! pngenc compression-level=1 "
        "! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false")

    def save_frame(sink):
        frame_buffer = sink.emit("pull-sample").get_buffer()
        Path(latest_frame_path + ".part").write_bytes(frame_buffer.extract_dup(0, frame_buffer.get_size()))
        os.replace(latest_frame_path + ".part", latest_frame_path)
        return Gst.FlowReturn.OK

    pipeline.get_by_name("sink").connect("new-sample", save_frame)
    pipeline.set_state(Gst.State.PLAYING)
    loop.run()


def image_pixel_signature(png):
    return subprocess.run(["identify", "-format", "%#", str(png)], check=True,
                          capture_output=True, text=True).stdout[:PIXEL_SIGNATURE_LENGTH]


def write_spaced_scenario(fixtures, capture_directory, gap_ms):
    transcript_events = [line for line in map(json.loads, (fixtures / "stream.jsonl").read_text().splitlines())
            if line["event"] == "transcript"]
    spaced_scenario_path = capture_directory / "sparse.jsonl"
    spaced_pushes = []
    for update_index in range(UPDATE_COUNT):
        first_push_index = update_index * SOURCE_PUSHES_BETWEEN_UPDATES
        update_start_ms = int(update_index * UPDATE_INTERVAL_SECONDS * MILLISECONDS_PER_SECOND)
        for push_offset in (0, SECOND_PUSH_OFFSET):
            push = transcript_events[first_push_index + push_offset]
            timestamp_ms = update_start_ms + push_offset // SECOND_PUSH_OFFSET * gap_ms
            spaced_push = {key: value for key, value in push.items() if key != "t"}
            spaced_push["offsetMs"] = timestamp_ms
            spaced_pushes.append(json.dumps(spaced_push) + "\n")
    spaced_scenario_path.write_text("".join(spaced_pushes))
    return spaced_scenario_path


@dataclass(frozen=True)
class ReplayWindow:
    app: subprocess.Popen
    window: str | None
    env: dict
    start: float


def capture_update_signatures(replay, latest_frame_path, capture_directory):
    app, window, env, start = replay.app, replay.window, replay.env, replay.start
    screen_signatures, x11_signatures, chat_signatures = [], [], []
    first_sample_offset = INITIAL_REPLAY_DELAY_SECONDS - 1
    update_sample_offsets = [
        INITIAL_REPLAY_DELAY_SECONDS + update_number * UPDATE_INTERVAL_SECONDS + SCREEN_SAMPLE_DELAY_SECONDS
        for update_number in range(UPDATE_COUNT)
    ]
    for update_index, sample_offset_seconds in enumerate([first_sample_offset, *update_sample_offsets]):
        time.sleep(max(0, start + sample_offset_seconds - time.monotonic()))
        if app.poll() is not None:
            raise SystemExit(f"app exited with code {app.returncode}")
        if not latest_frame_path.exists():
            raise SystemExit("no frame from ScreenCast")
        shot = capture_directory / f"screen{update_index}.png"
        shot.write_bytes(latest_frame_path.read_bytes())
        screen_signatures.append(image_pixel_signature(shot))
        chat_signatures.append(subprocess.run(["convert", str(shot), "-crop", "700x520+720+260", "-format",
                                    "%#", "info:"], check=True, capture_output=True,
                                   text=True).stdout[:PIXEL_SIGNATURE_LENGTH])
        line = f"update {update_index}: screen={screen_signatures[-1]}"
        if window:
            shot = capture_directory / f"x11-{update_index}.png"
            subprocess.run(["import", "-window", window, str(shot)], env=env, check=True,
                           timeout=30)
            x11_signatures.append(image_pixel_signature(shot))
            line += f" x11-read={x11_signatures[-1]}"
        print(line)
    (capture_directory / "chat.txt").write_text("\n".join(chat_signatures) + "\n")
    return screen_signatures, x11_signatures


def main():
    scripts_directory = Path(__file__).resolve().parent
    sys.path[:0] = [str(scripts_directory), str(scripts_directory.parents[1] / "scripts")]
    from session import LAVAPIPE, PRIVATE_DISPLAY_SIZE, find_x11_window_id
    from virtual_display import VirtualDisplay

    parser = argparse.ArgumentParser()
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("--wayland", action="store_true")
    parser.add_argument("--software", action="store_true")
    parser.add_argument("--gap-ms", type=int, default=1000)
    parser.add_argument("--bin", type=Path, default=scripts_directory.parent / ".out/codebun-ui-release")
    options = parser.parse_args()
    fixtures = options.fixtures.resolve()
    name = ("wayland" if options.wayland else "x11") + ("-sw" if options.software else "-hw")
    capture_directory = fixtures / f"shots-{name}-gap{options.gap_ms}"
    capture_directory.mkdir(exist_ok=True)

    spaced_scenario_path = write_spaced_scenario(fixtures, capture_directory, options.gap_ms)

    os.environ["CODEBUN_VIRTUAL_DISPLAY"] = "mutter"
    with VirtualDisplay(PRIVATE_DISPLAY_SIZE, accelerated=True, xwayland=not options.wayland) as display:
        env = display.env
        env["GST_REGISTRY"] = str(fixtures / "gst-registry.bin")
        subprocess.run(["gst-inspect-1.0", "pipewiresrc"], env=env, check=True, capture_output=True,
                       timeout=90)
        display.spawn(["pipewire"], stdout=display.log, stderr=display.log)
        time.sleep(1)
        display.spawn(["wireplumber", "--profile=policy"], stdout=display.log, stderr=display.log)
        latest_frame_path = capture_directory / "screen.png"
        latest_frame_path.unlink(missing_ok=True)
        display.spawn([sys.executable, "-B", str(Path(__file__).resolve()), "--cast", str(latest_frame_path)],
                      stdout=display.log, stderr=display.log)
        if not options.wayland:
            env.pop("WAYLAND_DISPLAY", None)
        if options.software:
            env.update(VK_ICD_FILENAMES=LAVAPIPE, VK_DRIVER_FILES=LAVAPIPE,
                       __EGL_VENDOR_LIBRARY_FILENAMES="/dev/null", LIBGL_ALWAYS_SOFTWARE="1")
        log = (capture_directory / "app.log").open("w+")
        app = display.spawn([str(options.bin.resolve()), "--state", str(fixtures / "ready.json"),
                             "--scenario", str(spaced_scenario_path), "--delay-ms", str(int(INITIAL_REPLAY_DELAY_SECONDS * MILLISECONDS_PER_SECOND))],
                            stderr=log)
        start = time.monotonic()
        window = None if options.wayland else find_x11_window_id(env, app)
        screen_signatures, x11_signatures = capture_update_signatures(
            ReplayWindow(app, window, env, start), latest_frame_path, capture_directory
        )
        log.seek(0)
        print("".join(line for line in log if "gpu=" in line), end="")

    def count_changed_signatures(signatures):
        return sum(before != after for before, after in zip(signatures, signatures[1:]))

    if x11_signatures:
        print(f"x11 read changed after {count_changed_signatures(x11_signatures)}/{UPDATE_COUNT} updates")
    all_updates_changed_screen = count_changed_signatures(screen_signatures) == UPDATE_COUNT
    print(f"{name}: screen changed after {count_changed_signatures(screen_signatures)}/{UPDATE_COUNT} updates: {'OK' if all_updates_changed_screen else 'STALE'}")
    sys.exit(0 if all_updates_changed_screen else 1)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--cast"]:
        capture_composited_frames(sys.argv[2])
    else:
        main()
