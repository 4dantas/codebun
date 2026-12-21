#!/usr/bin/env python3
"""Capture the native window at each reference size and fail when it differs from the reference PNG."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

REFERENCE_NAME = re.compile(r"(?:.*[-_@])?(\d+x\d+)\.png")
CAPTURE_TIMEOUT_SECONDS = 180
CLEANUP_TIMEOUT_SECONDS = 5


def run_magick(*arguments):
    executable = shutil.which("magick") or shutil.which("convert")
    completed = subprocess.run([executable, *arguments], capture_output=True, text=True)
    if completed.returncode:
        raise RuntimeError(f"ImageMagick failed: {completed.stderr.strip()}")
    return completed.stdout


def read_dimensions(image_path):
    return run_magick(str(image_path), "-format", "%wx%h", "info:")


def read_pixels(image_path):
    executable = shutil.which("magick") or shutil.which("convert")
    pixels = subprocess.check_output([executable, str(image_path), "-depth", "16", "rgba:-"])
    return memoryview(pixels).cast("Q")


def measure_difference(reference, actual):
    width, height = map(int, read_dimensions(reference).split("x"))
    expected = read_pixels(reference)
    captured = read_pixels(actual)
    if len(expected) != width * height or len(captured) != len(expected):
        raise RuntimeError("Unexpected pixel count")
    if expected == captured:
        return 0, ""
    left, top, right, bottom = width, height, 0, 0
    changed = 0
    for index, pixel in enumerate(expected):
        if pixel != captured[index]:
            row, column = divmod(index, width)
            left, right = min(left, column), max(right, column)
            top, bottom = min(top, row), max(bottom, row)
            changed += 1
    return changed, f"{right - left + 1}x{bottom - top + 1}+{left}+{top}"


def write_diff_image(reference, actual, diff_path):
    compare = [shutil.which("magick"), "compare"] if shutil.which("magick") else ["compare"]
    subprocess.run([*compare, str(reference), str(actual), str(diff_path)], capture_output=True)


def wait_keeping_stdin_open(command, environment, log):
    with subprocess.Popen(command, env=environment, stdin=subprocess.PIPE, stdout=log, stderr=log) as process:
        try:
            return process.wait(timeout=CAPTURE_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            process.terminate()
            try:
                process.wait(timeout=CLEANUP_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            raise


def capture_window(shot_script, actual, window_size, app_arguments):
    with tempfile.TemporaryFile(mode="w+", errors="replace") as log:
        environment = {**os.environ, "CODEBUN_UI_SIZE": window_size}
        environment.pop("CODEBUN_UI_FRAME", None)
        exit_code = wait_keeping_stdin_open(
            [str(shot_script), str(actual), *app_arguments], environment, log,
        )
        if exit_code or not actual.is_file():
            log.seek(0)
            raise RuntimeError(f"capture failed with exit code {exit_code}: {log.read().strip()}")


def check_reference(reference, window_size, output_directory, options):
    actual = output_directory / f"visual-{reference.stem}-actual.png"
    diff = output_directory / f"visual-{reference.stem}-diff.png"
    actual.unlink(missing_ok=True)
    diff.unlink(missing_ok=True)
    capture_window(options.shot, actual, window_size, options.app_arguments)
    reference_dimensions = read_dimensions(reference)
    actual_dimensions = read_dimensions(actual)
    if reference_dimensions != actual_dimensions:
        return False, f"image is {actual_dimensions}, reference is {reference_dimensions}; actual: {actual}"
    pixel_count, region = measure_difference(reference, actual)
    if pixel_count <= options.max_different_pixels:
        return True, f"{pixel_count} different pixels"
    write_diff_image(reference, actual, diff)
    return False, f"{pixel_count} different pixels in region {region}; actual: {actual}; diff: {diff}"


def parse_options(command_line):
    app_arguments = []
    if "--" in command_line:
        separator = command_line.index("--")
        command_line, app_arguments = command_line[:separator], command_line[separator:]
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Arguments after -- go to the app. CODEBUN_UI_* variables choose the screen being captured.",
    )
    parser.add_argument("references", type=Path, help="folder of reference PNGs named [label-]WIDTHxHEIGHT.png")
    parser.add_argument("--max-different-pixels", type=int, default=0)
    parser.add_argument("--shot", type=lambda path: Path(path).resolve(), default=Path(__file__).resolve().with_name("shot.sh"))
    options = parser.parse_args(command_line)
    if options.shot == Path(__file__).resolve().with_name("shot.sh") and not any(
        flag in app_arguments for flag in ("--state", "--bench")
    ):
        app_arguments = ["--", "--state", str(Path(__file__).resolve().parents[1] / "bench/ready.json"), *app_arguments[1:]]
    options.app_arguments = app_arguments
    return options


def main():
    options = parse_options(sys.argv[1:])
    references = sorted(
        (path.resolve(), match.group(1))
        for path in options.references.glob("*.png")
        if (match := REFERENCE_NAME.fullmatch(path.name))
    )
    if not references:
        print(f"no reference named [label-]WIDTHxHEIGHT.png in {options.references}", file=sys.stderr)
        return 2
    evidence_directory = os.environ.get("CODEBUN_EVIDENCE_DIR")
    output_directory = Path(evidence_directory or tempfile.mkdtemp(prefix="codebun-visual-")).resolve()
    output_directory.mkdir(parents=True, exist_ok=True)
    report = []
    failure_count = 0
    for reference, window_size in references:
        try:
            matched, detail = check_reference(reference, window_size, output_directory, options)
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            matched, detail = False, str(error)
        failure_count += not matched
        report.append(f"{'ok' if matched else 'FAIL'} {reference.name}: {detail}")
        print(report[-1], flush=True)
    report.append(f"{len(references) - failure_count} matched, {failure_count} failed")
    print(report[-1])
    if evidence_directory:
        (output_directory / "visual-report.txt").write_text("\n".join(report) + "\n")
    elif not failure_count:
        shutil.rmtree(output_directory)
    return 1 if failure_count else 0


if __name__ == "__main__":
    sys.exit(main())
