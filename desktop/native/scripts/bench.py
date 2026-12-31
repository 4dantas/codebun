#!/usr/bin/env python3
"""Measure the release GPUI window with the recorded scenarios in desktop/native/bench."""
import argparse
from collections.abc import Iterator
from contextlib import closing
from dataclasses import dataclass
import json
import os
from pathlib import Path
import signal
from statistics import median
import subprocess
import time

from benchmark_events import continue_benchmark, expect_event, read_events
from benchmark_processes import process_identity, sample_app_processes
from benchmark_window import APP_CONTENT_SIZE, EXPECTED_VIEWPORT, restore_size_and_focus
from session import PRIVATE_DISPLAY_SIZE, VirtualDisplay, find_x11_window_id

SCENARIOS = ("busy", "stream", "steps", "switch")
MILLISECONDS_PER_CPU_TICK = 1000 / os.sysconf("SC_CLK_TCK")
BINARY = Path(__file__).resolve().parents[1] / ".out/codebun-ui-release"
PSS_SAMPLE_COUNT = 5
PSS_SAMPLE_INTERVAL_SECONDS = 0.3
PSS_INITIAL_IDLE_SECONDS = 4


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


@dataclass(frozen=True)
class BenchmarkRound:
    fixtures: Path
    output: Path
    verify_frames: bool
    screenshot: bool


@dataclass(frozen=True)
class BenchmarkSession:
    events: Iterator[dict]
    marker: bytes
    app: subprocess.Popen


def measure(round_number, options, sample_log):
    round_metadata = dict(variant="native", round=round_number)
    round_prefix = f"{round_number:02d}-native"

    def emit(**record):
        sample_log.write(json.dumps(round_metadata | record) + "\n")

    with (
        (options.output / f"{round_prefix}.log").open("xb", buffering=0) as log,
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
        if options.verify_frames:
            env["CODEBUN_BENCH_VERIFY_FRAMES"] = "1"
        marker = f"CODEBUN_STATE_DIR={env['CODEBUN_STATE_DIR']}".encode()
        started = time.monotonic()
        app = display.spawn(
            [str(BINARY), "--bench", str(options.fixtures)], cwd=profile_directory,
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
            if options.screenshot:
                subprocess.run(["import", "-window", window, str(options.output / f"{round_prefix}.png")],
                               env=env, timeout=30, check=True)
            continue_benchmark(app)

            session = BenchmarkSession(events, marker, app)
            scenarios = {}
            for name in SCENARIOS:
                scenarios[name] = measure_scenario(name, session, emit)

            if options.verify_frames:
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


def measure_scenario(name, session, emit):
    events, marker, app = session.events, session.marker, session.app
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
                settings = BenchmarkRound(
                    fixtures, output,
                    verify_frames=is_first_round and options.verify_frames,
                    screenshot=is_first_round and options.screenshot,
                )
                measure(round_number, settings, sample_log)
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
