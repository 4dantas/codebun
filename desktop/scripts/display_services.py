import os
import select
import signal
import subprocess
import time


class DisplayUnavailable(RuntimeError):
    pass


def read_service_line(stream, process, timeout=8):
    deadline = time.monotonic() + timeout
    data = b""
    while time.monotonic() < deadline:
        if select.select([stream], [], [], max(0, deadline - time.monotonic()))[0]:
            chunk = os.read(stream.fileno(), 256)
            if not chunk:
                break
            data += chunk
            if b"\n" in data:
                return data.split(b"\n", 1)[0].decode().strip()
        if process.poll() is not None:
            break
    raise DisplayUnavailable("virtual display service did not become ready")


def stop_service(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    finally:
        process.wait()
