#!/usr/bin/env python3
import ctypes
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from virtual_display import VirtualDisplay  # noqa: E402

desktop = here.parent


def clients(env):
    out = subprocess.run(["xprop", "-root", "_NET_CLIENT_LIST"], env=env, capture_output=True, text=True).stdout
    return [part.strip(",") for part in out.split() if part.startswith("0x")]


def wait(condition, what, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = condition()
        if value:
            return value
        time.sleep(0.2)
    raise SystemExit(f"timed out waiting for {what}")


class ClientMessage(ctypes.Structure):
    _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
                ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
                ("format", ctypes.c_int), ("data", ctypes.c_long * 5), ("pad", ctypes.c_long * 12)]


def close_window(env, window):
    xlib = ctypes.CDLL("libX11.so.6")
    xlib.XOpenDisplay.restype = ctypes.c_void_p
    xlib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    xlib.XDefaultRootWindow.restype = ctypes.c_ulong
    xlib.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    xlib.XInternAtom.restype = ctypes.c_ulong
    xlib.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    xlib.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
    xlib.XFlush.argtypes = [ctypes.c_void_p]
    xlib.XCloseDisplay.argtypes = [ctypes.c_void_p]
    os.environ["XAUTHORITY"] = env["XAUTHORITY"]
    display = xlib.XOpenDisplay(env["DISPLAY"].encode())
    if not display:
        raise SystemExit("cannot open the private X display")
    try:
        event = ClientMessage(type=33, send_event=1, display=display, window=int(window, 16),
                              message_type=xlib.XInternAtom(display, b"_NET_CLOSE_WINDOW", 0), format=32)
        event.data[0], event.data[1] = 0, 2
        root = xlib.XDefaultRootWindow(display)
        xlib.XSendEvent(display, root, 0, (1 << 19) | (1 << 20), ctypes.byref(event))
        xlib.XFlush(display)
    finally:
        xlib.XCloseDisplay(display)


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/codebun-native-smoke").resolve()
    out.mkdir(parents=True, exist_ok=True)
    bun = shutil.which("bun") or str(Path.home() / ".bun/bin/bun")
    binary = os.environ.get("CODEBUN_UI_BIN") or next(
        (str(p) for p in (desktop / "native/.out/codebun-ui-release", desktop / "native/.out/codebun-ui") if p.is_file()), None)
    if not binary:
        raise SystemExit("build codebun-ui first (desktop/native/scripts/build.sh)")
    root = Path(tempfile.mkdtemp(prefix="codebun-native-smoke-"))
    try:
        workspace = root / "workspace"
        workspace.mkdir()
        (workspace / "README.md").write_text("# Smoke\n")
        subprocess.run(["git", "init", "-q", str(workspace)], check=True)
        os.environ["CODEBUN_VIRTUAL_DISPLAY"] = "mutter"
        with VirtualDisplay((1920, 1200), accelerated=True, xwayland=True) as display:
            env = display.env
            env.pop("WAYLAND_DISPLAY", None)
            env.update(PATH="/usr/bin:/bin", HOME=str(root / "home"), CODEBUN_STATE_DIR=str(root / "state"),
                       CODEBUN_NO_UPDATE="1", CODEBUN_UI_BIN=binary, CODEBUN_UI_SIZE="1200x760")
            (root / "home").mkdir()
            log = open(out / "host.log", "wb")
            host = display.spawn([bun, str(desktop / "src/host/native.ts"), str(workspace)], stdout=log, stderr=log)
            first = wait(lambda: clients(env)[:1], "the first window", 60)
            second_launch = display.spawn([bun, str(desktop / "src/host/native.ts")], stdout=log, stderr=log)
            code = second_launch.wait(timeout=60)
            if code != 0:
                raise SystemExit(f"the second launch exited {code} (expected 0: forwarded)")
            windows = wait(lambda: (ids := clients(env)) and len(ids) >= 2 and ids, "the second window", 60)
            if host.poll() is not None:
                raise SystemExit(f"host exited early: {host.returncode}")
            time.sleep(float(os.environ.get("CODEBUN_UI_SETTLE", 4)))
            shots = []
            for index, window in enumerate(windows[:2], 1):
                path = out / f"window-{index}.png"
                subprocess.run(["import", "-window", window, str(path)], env=env, check=True, timeout=30)
                shots.append(str(path))
            for window in windows[:2]:
                close_window(env, window)
                time.sleep(0.5)
            code = host.wait(timeout=45)
            print(f"windows: {len(windows)} (first {first[0]}); host exit: {code}")
            print("\n".join(shots + [str(out / "host.log")]))
            if code != 0:
                raise SystemExit(1)
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
