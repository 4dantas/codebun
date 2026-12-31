import json
import os
import selectors
import time

BENCHMARK_EVENT_PREFIX = b"codebun-bench "
EVENT_TIMEOUT_SECONDS = 45
STDERR_READ_BYTES = 4096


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
