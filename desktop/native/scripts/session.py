#!/usr/bin/env python3
import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from virtual_display import VirtualDisplay  # noqa: E402

PRIVATE_DISPLAY_SIZE = (1920, 1200)
SCREENSHOT_POINTER_INSET = 24
KIB_PER_MIB = 1024
SCREENSHOT_SETTLE_SECONDS = 3
PSS_SETTLE_SECONDS = 10
WINDOW_POLL_INTERVAL_SECONDS = 0.2
LAVAPIPE = "/usr/share/vulkan/icd.d/lvp_icd.x86_64.json"


def process_tree_pids(pid):
    pids = [pid]
    for parent in pids:
        for children in Path(f"/proc/{parent}/task").glob("*/children"):
            try:
                pids += [int(child) for child in children.read_text().split()]
            except OSError:
                pass
    return pids


def read_memory_rollup(pid):
    try:
        lines = Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines()[1:]
    except OSError:
        return {}
    return {key.rstrip(":"): int(value) for key, value, *_ in (line.split() for line in lines)}


def find_x11_window_id(display_environment, app, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and app.poll() is None:
        client_list_output = subprocess.run(["xprop", "-root", "_NET_CLIENT_LIST"], env=display_environment,
                             capture_output=True, text=True).stdout
        client_window_ids = [client_id_token.strip(",") for client_id_token in client_list_output.split() if client_id_token.startswith("0x")]
        if client_window_ids:
            return client_window_ids[-1]
        time.sleep(WINDOW_POLL_INTERVAL_SECONDS)
    raise SystemExit(f"no window appeared (app exit code: {app.poll()})")


def open_xwayland_connection(xlib, display_environment):
    previous_xauthority = os.environ.get("XAUTHORITY")
    os.environ["XAUTHORITY"] = display_environment["XAUTHORITY"]
    try:
        connection = xlib.XOpenDisplay(display_environment["DISPLAY"].encode())
    finally:
        if previous_xauthority is None:
            os.environ.pop("XAUTHORITY", None)
        else:
            os.environ["XAUTHORITY"] = previous_xauthority
    if not connection:
        raise RuntimeError("cannot open private XWayland display")
    return connection


def move_pointer_in_window(display_environment: dict[str, str], window_id: str, relative_x: int, relative_y: int) -> None:
    xlib = ctypes.CDLL("libX11.so.6")
    xtest = ctypes.CDLL("libXtst.so.6")
    display_pointer_type = ctypes.c_void_p
    x11_window_type = ctypes.c_ulong
    xlib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    xlib.XOpenDisplay.restype = display_pointer_type
    xlib.XDefaultRootWindow.argtypes = [display_pointer_type]
    xlib.XDefaultRootWindow.restype = x11_window_type
    xlib.XTranslateCoordinates.argtypes = [
        display_pointer_type, x11_window_type, x11_window_type, ctypes.c_int, ctypes.c_int,
        ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(x11_window_type),
    ]
    xlib.XTranslateCoordinates.restype = ctypes.c_int
    xlib.XCloseDisplay.argtypes = [display_pointer_type]
    xlib.XSync.argtypes = [display_pointer_type, ctypes.c_int]
    xtest.XTestFakeMotionEvent.argtypes = [
        display_pointer_type, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong,
    ]

    connection = open_xwayland_connection(xlib, display_environment)
    try:
        root = xlib.XDefaultRootWindow(connection)
        screen_x = ctypes.c_int(0)
        screen_y = ctypes.c_int(0)
        child = x11_window_type(0)
        xlib.XTranslateCoordinates(
            connection, int(window_id, 16), root, relative_x, relative_y,
            ctypes.byref(screen_x), ctypes.byref(screen_y), ctypes.byref(child),
        )
        xtest.XTestFakeMotionEvent(connection, -1, screen_x.value, screen_y.value, 0)
        xlib.XSync(connection, 0)
    finally:
        xlib.XCloseDisplay(connection)


def main():
    mode, app_arguments = sys.argv[1], sys.argv[2:]
    screenshot_path = None
    if mode == "shot":
        if not app_arguments:
            raise SystemExit("usage: shot.sh <out.png> [-- app args]")
        screenshot_path = Path(app_arguments.pop(0)).resolve()
    if app_arguments[:1] == ["--"]:
        app_arguments = app_arguments[1:]
    build_output_directory = Path(__file__).resolve().parents[1] / ".out"
    binary = Path(os.environ.get("CODEBUN_UI_BIN", build_output_directory / "codebun-ui-release")).resolve()
    if not binary.is_file():
        raise SystemExit(f"binary not found: {binary} (build it first, see README.md)")
    uses_xwayland = mode == "shot" or os.environ.get("CODEBUN_UI_X11") == "1"
    settle_seconds = float(os.environ.get("CODEBUN_UI_SETTLE", SCREENSHOT_SETTLE_SECONDS if mode == "shot" else PSS_SETTLE_SECONDS))

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    os.environ["CODEBUN_VIRTUAL_DISPLAY"] = "mutter"
    with VirtualDisplay(PRIVATE_DISPLAY_SIZE, accelerated=True, xwayland=uses_xwayland) as display:
        env = display.env
        if uses_xwayland:
            env.pop("WAYLAND_DISPLAY", None)
        if os.environ.get("CODEBUN_UI_SOFTWARE", "1" if mode == "shot" else "0") == "1":
            env.update(VK_ICD_FILENAMES=LAVAPIPE, VK_DRIVER_FILES=LAVAPIPE,
                       __EGL_VENDOR_LIBRARY_FILENAMES="/dev/null", LIBGL_ALWAYS_SOFTWARE="1")
        app = display.spawn([str(binary), *app_arguments])
        app_window_id = find_x11_window_id(env, app) if uses_xwayland else None
        if mode == "shot":
            move_pointer_in_window(env, app_window_id, SCREENSHOT_POINTER_INSET, SCREENSHOT_POINTER_INSET)
        time.sleep(settle_seconds)
        if app.poll() is not None:
            raise SystemExit(f"app exited early with code {app.returncode}")
        print(f"backend: {'XWayland' if uses_xwayland else 'Wayland'}")
        if mode == "shot":
            screenshot_path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["import", "-window", app_window_id, str(screenshot_path)], env=env, check=True, timeout=30)
            print(screenshot_path)
            return
        total_pss_kib = 0
        for pid in process_tree_pids(app.pid):
            memory_rollup = read_memory_rollup(pid)
            total_pss_kib += memory_rollup.get("Pss", 0)
            print(f"pid {pid} {Path(f'/proc/{pid}/comm').read_text().strip()}: "
                  f"PSS {memory_rollup.get('Pss', 0) / KIB_PER_MIB:.1f} MiB, RSS {memory_rollup.get('Rss', 0) / KIB_PER_MIB:.1f} MiB, "
                  f"private dirty {memory_rollup.get('Private_Dirty', 0) / KIB_PER_MIB:.1f} MiB")
        print(f"tree PSS after {settle_seconds:g}s idle: {total_pss_kib / KIB_PER_MIB:.1f} MiB")


if __name__ == "__main__":
    main()
