#!/usr/bin/env python3
"""Measure the release GPUI window with the recorded scenarios in desktop/native/bench."""
import argparse
from contextlib import closing
import ctypes
import json
import os
from pathlib import Path
import selectors
import signal
from statistics import median
import subprocess
import time

from session import PRIVATE_DISPLAY_SIZE, VirtualDisplay, find_x11_window_id, open_xwayland_connection

SCENARIOS = ("busy", "stream", "steps", "switch")
MILLISECONDS_PER_CPU_TICK = 1000 / os.sysconf("SC_CLK_TCK")
BINARY = Path(__file__).resolve().parents[1] / ".out/codebun-ui-release"
BENCHMARK_EVENT_PREFIX = b"codebun-bench "
EVENT_TIMEOUT_SECONDS = 45
STDERR_READ_BYTES = 4096
PSS_SAMPLE_COUNT = 5
PSS_SAMPLE_INTERVAL_SECONDS = 0.3
PSS_INITIAL_IDLE_SECONDS = 4
APP_CONTENT_SIZE = (1360, 860)
CLIENT_SHADOW = 20
EXPECTED_VIEWPORT = (APP_CONTENT_SIZE[0] + 2 * CLIENT_SHADOW, APP_CONTENT_SIZE[1] + 2 * CLIENT_SHADOW)
X_CLIENT_MESSAGE = 33
NET_WM_STATE_REMOVE = 0
SOURCE_APPLICATION = 1
SUBSTRUCTURE_NOTIFY_AND_REDIRECT_MASK = (1 << 19) | (1 << 20)
REVERT_TO_PARENT = 2
CURRENT_TIME = 0


def read_events(stderr, log):
    partial_line = b""
    with selectors.DefaultSelector() as selector:
        selector.register(stderr, selectors.EVENT_READ)
        while True:
            deadline = time.monotonic() + EVENT_TIMEOUT_SECONDS
            while True:
                timeout = deadline - time.monotonic()
                if timeout <= 0 or not selector.select(timeout):
                    raise TimeoutError("native benchmark stopped responding")
                stderr_bytes = os.read(stderr.fileno(), STDERR_READ_BYTES)
                if not stderr_bytes:
                    raise RuntimeError("native benchmark closed stderr before finishing")
                log.write(stderr_bytes)
                *lines, partial_line = (partial_line + stderr_bytes).split(b"\n")
                for line in lines:
                    if line.startswith(BENCHMARK_EVENT_PREFIX):
                        yield json.loads(line[len(BENCHMARK_EVENT_PREFIX):])
                        deadline = time.monotonic() + EVENT_TIMEOUT_SECONDS


def expect_event(events, event, scenario=None):
    message = next(events)
    if message["event"] == "error":
        raise RuntimeError(message["message"])
    if (message["event"], message.get("scenario")) != (event, scenario):
        raise RuntimeError(f"expected {event} {scenario or ''}, got {message}")
    return message


def continue_benchmark(app):
    app.stdin.write(b"continue\n")
    app.stdin.flush()


class ClientMessage(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", ctypes.c_long * 5),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("client", ClientMessage), ("pad", ctypes.c_long * 24)]


def restore_size_and_focus(display_environment, window):
    def is_maximized():
        state = subprocess.run(["xprop", "-id", window, "_NET_WM_STATE"], env=display_environment,
                               capture_output=True, check=True, timeout=5).stdout
        return b"_NET_WM_STATE_MAXIMIZED_" in state

    needs_restore = is_maximized()
    xlib = ctypes.CDLL("libX11.so.6")
    display_pointer_type = ctypes.c_void_p
    xlib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    xlib.XOpenDisplay.restype = display_pointer_type
    xlib.XDefaultRootWindow.argtypes = [display_pointer_type]
    xlib.XDefaultRootWindow.restype = ctypes.c_ulong
    xlib.XInternAtom.argtypes = [display_pointer_type, ctypes.c_char_p, ctypes.c_int]
    xlib.XInternAtom.restype = ctypes.c_ulong
    xlib.XSendEvent.argtypes = [display_pointer_type, ctypes.c_ulong, ctypes.c_int, ctypes.c_long,
                               ctypes.POINTER(XEvent)]
    xlib.XMoveResizeWindow.argtypes = [display_pointer_type, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
                                       ctypes.c_uint, ctypes.c_uint]
    xlib.XGetGeometry.argtypes = [display_pointer_type, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                 *([ctypes.POINTER(ctypes.c_int)] * 2),
                                 *([ctypes.POINTER(ctypes.c_uint)] * 4)]
    xlib.XSetInputFocus.argtypes = [display_pointer_type, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    xlib.XFlush.argtypes = [display_pointer_type]
    xlib.XSync.argtypes = [display_pointer_type, ctypes.c_int]
    xlib.XCloseDisplay.argtypes = [display_pointer_type]
    connection = open_xwayland_connection(xlib, display_environment)
    try:
        native_window_id = int(window, 16)
        if needs_restore:
            state, horizontal, vertical = (
                xlib.XInternAtom(connection, name, 0) for name in
                (b"_NET_WM_STATE", b"_NET_WM_STATE_MAXIMIZED_HORZ", b"_NET_WM_STATE_MAXIMIZED_VERT")
            )
            message = XEvent()
            message.client = ClientMessage(
                X_CLIENT_MESSAGE, 0, 1, connection, native_window_id, state, 32,
                (ctypes.c_long * 5)(NET_WM_STATE_REMOVE, horizontal, vertical, SOURCE_APPLICATION, 0),
            )
            root = xlib.XDefaultRootWindow(connection)
            if not xlib.XSendEvent(connection, root, 0, SUBSTRUCTURE_NOTIFY_AND_REDIRECT_MASK, ctypes.byref(message)):
                raise RuntimeError("cannot request that mutter restore the benchmark window")
            xlib.XSync(connection, 0)
            wait_until(lambda: not is_maximized(), timeout=5)
        width, height = EXPECTED_VIEWPORT
        left, top = (PRIVATE_DISPLAY_SIZE[0] - width) // 2, (PRIVATE_DISPLAY_SIZE[1] - height) // 2
        root = ctypes.c_ulong()
        actual_x, actual_y = ctypes.c_int(), ctypes.c_int()
        actual_width, actual_height, border, depth = (ctypes.c_uint() for _ in range(4))

        def has_requested_geometry():
            geometry = (root, actual_x, actual_y, actual_width, actual_height, border, depth)
            if not xlib.XGetGeometry(connection, native_window_id, *(ctypes.byref(field) for field in geometry)):
                raise RuntimeError("cannot read the X11 window geometry")
            if (actual_width.value, actual_height.value) == EXPECTED_VIEWPORT:
                return True
            xlib.XMoveResizeWindow(connection, native_window_id, left, top, width, height)
            xlib.XFlush(connection)
            return False

        try:
            wait_until(has_requested_geometry, timeout=5)
        except TimeoutError as error:
            raise RuntimeError(f"mutter left the X11 window at {actual_width.value}×{actual_height.value}") from error
        xlib.XSetInputFocus(connection, native_window_id, REVERT_TO_PARENT, CURRENT_TIME)
        xlib.XSync(connection, 0)
    finally:
        xlib.XCloseDisplay(connection)


def read_marked_processes(marker, *, memory=False):
    process_samples = []
    for process_directory in Path("/proc").iterdir():
        if not process_directory.name.isdigit():
            continue
        try:
            if marker not in (process_directory / "environ").read_bytes().split(b"\0"):
                continue
            stat = (process_directory / "stat").read_text()
            name, stat_fields = stat[stat.find("(") + 1:].rsplit(")", 1)
            fields_after_process_name = stat_fields.split()
            if fields_after_process_name[0] == "Z":
                continue
            process_sample = dict(pid=int(process_directory.name), name=name, ppid=int(fields_after_process_name[1]), start_ticks=int(fields_after_process_name[19]),
                       utime=int(fields_after_process_name[11]), stime=int(fields_after_process_name[12]))
            if memory:
                pss_line = next(line for line in (process_directory / "smaps_rollup").read_text().splitlines()
                           if line.startswith("Pss:"))
                process_sample["pss_kib"] = int(pss_line.split()[1])
            process_samples.append(process_sample)
        except (OSError, ProcessLookupError):
            continue
    return sorted(process_samples, key=lambda process_sample: process_sample["pid"])


def wait_until(check_window, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if window_status := check_window():
            return window_status
        time.sleep(.1)
    raise TimeoutError("timed out waiting for the window")


def process_identity(process_sample):
    return process_sample["pid"], process_sample["start_ticks"]


def sample_app_processes(marker, pid, *, memory=False):
    rows = read_marked_processes(marker, memory=memory)
    if not any(row["pid"] == pid for row in rows):
        raise RuntimeError(f"native UI process {pid} missing from /proc sample")
    return rows


def scenario_medians(samples):
    """Take the median of each metric across launches, including the per-run frame p95.

    >>> samples = [
    ...     {"total_cpu_ms": cpu, "total_pss_kib": pss, "frames": {
    ...         "p50Ms": p50, "p95Ms": p95, "over33Pct": over,
    ...     }} for cpu, pss, p50, p95, over in [(90, 300, 17, 32, 0), (30, 500, 16, 42, 2),
    ...                                     (60, 400, 20, 25, 1)]
    ... ]
    >>> scenario_medians(samples)
    {'total_cpu_ms': 60, 'total_pss_kib': 400, 'p50Ms': 17, 'p95Ms': 32, 'over33Pct': 1}
    """
    return {key: median(row[key] for row in samples) for key in ("total_cpu_ms", "total_pss_kib")} | {
        key: median(row["frames"][key] for row in samples)
        for key in ("p50Ms", "p95Ms", "over33Pct")
    }


def measure(round_number, fixtures, output, sample_log, *, verify_frames, screenshot):
    round_metadata = dict(variant="native", round=round_number)
    round_prefix = f"{round_number:02d}-native"

    def emit(**record):
        sample_log.write(json.dumps(round_metadata | record) + "\n")

    with (
        (output / f"{round_prefix}.log").open("xb", buffering=0) as log,
        VirtualDisplay(PRIVATE_DISPLAY_SIZE, accelerated=True, xwayland=True) as display,
    ):
        env = display.env
        if display.backend != "mutter" or env.get("GDK_BACKEND") != "x11":
            raise RuntimeError("benchmark requires private mutter with XWayland")
        env.pop("WAYLAND_DISPLAY", None)
        profile_directory = Path(env["XDG_RUNTIME_DIR"]) / "profile"
        profile_directory.mkdir()
        env.update(
            HOME=str(profile_directory), CODEBUN_STATE_DIR=str(profile_directory / "state"),
            CODEBUN_UI_SIZE=f"{APP_CONTENT_SIZE[0]}x{APP_CONTENT_SIZE[1]}",
            CODEBUN_BENCH_SYNC="1", LANG="en_US.UTF-8",
        )
        env.pop("CODEBUN_BENCH_VERIFY_FRAMES", None)
        if verify_frames:
            env["CODEBUN_BENCH_VERIFY_FRAMES"] = "1"
        marker = f"CODEBUN_STATE_DIR={env['CODEBUN_STATE_DIR']}".encode()
        started = time.monotonic()
        app = display.spawn(
            [str(BINARY), "--bench", str(fixtures)], cwd=profile_directory,
            stdin=subprocess.PIPE, stdout=log, stderr=subprocess.PIPE,
        )
        with app.stdin, app.stderr, closing(read_events(app.stderr, log)) as events:
            expect_event(events, "loaded")
            emit(kind="startup", ready_frame_ms=1000 * (time.monotonic() - started))
            window = find_x11_window_id(env, app)
            restore_size_and_focus(env, window)
            viewport_report = expect_event(events, "focused")
            emit(kind="window", **viewport_report)
            gpu = viewport_report["gpu"]
            if not gpu or gpu["is_software_emulated"] or "llvmpipe" in gpu["device_name"].lower():
                raise RuntimeError(f"benchmark requires an accelerated GPUI adapter: {gpu}")
            if (viewport_report["width"], viewport_report["height"]) != EXPECTED_VIEWPORT or viewport_report["scale"] != 1:
                raise RuntimeError(f"expected a {EXPECTED_VIEWPORT[0]}×{EXPECTED_VIEWPORT[1]} logical viewport at scale 1: {viewport_report}")
            print(f"{round_prefix} {viewport_report['width']:g}×{viewport_report['height']:g} @ {viewport_report['scale']:g} "
                  f"XWayland, {gpu['device_name']} ({gpu['driver_name']})", flush=True)

            sample_idle_memory(marker, app.pid, emit)
            if screenshot:
                subprocess.run(["import", "-window", window, str(output / f"{round_prefix}.png")],
                               env=env, timeout=30, check=True)
            continue_benchmark(app)

            scenarios = {}
            for name in SCENARIOS:
                scenarios[name] = measure_scenario(name, events, marker, app, emit)

            if verify_frames:
                frame_check = expect_event(events, "frame-check")
                emit(kind="frame-check", **frame_check)
                print(f"{round_prefix} frame check: {frame_check['idle_intervals']} idle intervals, "
                      f"{frame_check['idle_renders']} idle renders / {frame_check['sampled_renders']} with sampler, "
                      f"stall interval {frame_check['stall_frame_ms']} ms", flush=True)
            expect_event(events, "done")
            exit_code = app.wait(timeout=10)
            emit(kind="shutdown", exit_code=exit_code)
            if exit_code:
                raise RuntimeError(f"native UI exited with status {exit_code}")

    print(round_prefix, {name: sample["total_cpu_ms"] for name, sample in scenarios.items()}, flush=True)


def sample_idle_memory(marker, app_pid, emit):
    time.sleep(PSS_INITIAL_IDLE_SECONDS)
    for sample_number in range(1, PSS_SAMPLE_COUNT + 1):
        processes = sample_app_processes(marker, app_pid, memory=True)
        total_pss_kib = sum(row["pss_kib"] for row in processes)
        emit(kind="pss", windows=1, sample=sample_number, processes=processes, total_pss_kib=total_pss_kib)
        time.sleep(PSS_SAMPLE_INTERVAL_SECONDS)


def measure_scenario(name, events, marker, app, emit):
    expect_event(events, "before", name)
    starting_processes = sample_app_processes(marker, app.pid)
    continue_benchmark(app)
    scenario_report = expect_event(events, "after", name)
    ending_processes = sample_app_processes(marker, app.pid)
    memory_samples = sample_app_processes(marker, app.pid, memory=True)
    starting_by_identity = {process_identity(row): row for row in starting_processes}
    if starting_by_identity.keys() != {process_identity(row) for row in ending_processes} or starting_by_identity.keys() != {
        process_identity(row) for row in memory_samples
    }:
        raise RuntimeError(f"process set changed in {name}")
    for row in ending_processes:
        previous = starting_by_identity[process_identity(row)]
        elapsed_cpu_ticks = row["utime"] + row["stime"] - previous["utime"] - previous["stime"]
        row["cpu_ms"] = MILLISECONDS_PER_CPU_TICK * elapsed_cpu_ticks
    frames = scenario_report["frames"]
    if not frames["frames"] or frames["inactiveFrames"]:
        raise RuntimeError(f"invalid frame sample for {name}: {frames}")
    scenario_sample = dict(
        total_cpu_ms=sum(row["cpu_ms"] for row in ending_processes),
        total_pss_kib=sum(row["pss_kib"] for row in memory_samples),
        frames=frames,
    )
    continue_benchmark(app)
    emit(kind="scenario", scenario=name, duration_ms=scenario_report["durationMs"],
         start=starting_processes, end=ending_processes, memory=memory_samples, **scenario_sample)
    return scenario_sample


def completed_rounds(samples):
    pss_by_round, scenarios_by_round, complete_rounds = {}, {}, []
    with samples.open() as source:
        for line in source:
            record = json.loads(line)
            if record["variant"] != "native":
                continue
            round_number, kind = record["round"], record["kind"]
            if kind == "pss" and record["windows"] == 1:
                pss_by_round.setdefault(round_number, []).append(record["total_pss_kib"])
            elif kind == "scenario":
                scenarios_by_round.setdefault(round_number, {})[record["scenario"]] = record
            elif kind == "shutdown" and record["exit_code"] == 0:
                pss_samples = pss_by_round.pop(round_number, [])
                scenario_samples = scenarios_by_round.pop(round_number, {})
                if len(pss_samples) != PSS_SAMPLE_COUNT or set(scenario_samples) != set(SCENARIOS):
                    raise RuntimeError(f"incomplete native samples for round {round_number}")
                complete_rounds.append((median(pss_samples), scenario_samples))
    return complete_rounds


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", type=Path, help="directory containing ready.json and scenario JSONL")
    parser.add_argument("output", type=Path, help="directory for samples.jsonl and per-round logs")
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--start-round", type=int, default=1)
    parser.add_argument("--verify-frames", action="store_true", help="probe GPUI cadence after the first round")
    parser.add_argument("--screenshot", action="store_true", help="capture the ready window in the first round")
    options = parser.parse_args()
    if min(options.rounds, options.start_round) < 1:
        parser.error("round counts and numbers must be positive")
    if not BINARY.is_file():
        parser.error(f"{BINARY} is missing (run scripts/build.sh release in desktop/native)")
    fixtures = options.fixtures.resolve()
    for fixture_file in ("ready.json", *(f"{name}.jsonl" for name in SCENARIOS)):
        if not (fixtures / fixture_file).is_file():
            parser.error(f"missing fixture: {fixtures / fixture_file}")
    output = options.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    if options.start_round == 1 and (output / "samples.jsonl").exists():
        parser.error(f"{output}/samples.jsonl already exists")

    def interrupted(signum, _frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, interrupted)
    os.environ["CODEBUN_VIRTUAL_DISPLAY"] = "mutter"
    samples = output / "samples.jsonl"
    with samples.open("a", buffering=1) as sample_log:
        for round_number in range(options.start_round, options.start_round + options.rounds):
            is_first_round = round_number == options.start_round
            try:
                measure(
                    round_number, fixtures, output, sample_log,
                    verify_frames=is_first_round and options.verify_frames,
                    screenshot=is_first_round and options.screenshot,
                )
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                raise SystemExit(f"native round {round_number}: {error}. See {output / f'{round_number:02d}-native.log'}") from error

    rounds = completed_rounds(samples)
    print(f"\nNative GPUI, median of {len(rounds)} launch(es)")
    print(f"Total PSS, 1 window (MiB): {median(pss for pss, _ in rounds) / 1024:.2f}")
    print("| Scenario | Total CPU, ms | End PSS, MiB | Frame p50, ms | Frame p95, ms | Frames over 33 ms |")
    print("|---|---:|---:|---:|---:|---:|")
    for name in SCENARIOS:
        median_statistics = scenario_medians([scenarios[name] for _, scenarios in rounds])
        print(f"| `{name}` | {median_statistics['total_cpu_ms']:.0f} | {median_statistics['total_pss_kib'] / 1024:.2f} | "
              f"{median_statistics['p50Ms']:.2f} | {median_statistics['p95Ms']:.2f} | {median_statistics['over33Pct']:.3f}% |")


if __name__ == "__main__":
    main()
