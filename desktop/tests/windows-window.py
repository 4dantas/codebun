import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

WM_NCHITTEST = 0x84
WM_NCMOUSEMOVE = 0xA0
WM_NCLBUTTONDOWN = 0xA1
WM_NCLBUTTONUP = 0xA2
HTMINBUTTON = 8
HTMAXBUTTON = 9
HTCLOSE = 20
SW_RESTORE = 9
BASE_DPI = 96
TITLE_MIDPOINT = 18
BUTTON_WIDTH = 40
POLL_SECONDS = 0.2
TIMEOUT_SECONDS = 30

user32 = ctypes.WinDLL("user32", use_last_error=True)
window_callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [window_callback, wintypes.LPARAM]
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
user32.GetDpiForWindow.argtypes = [wintypes.HWND]
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsZoomed.argtypes = [wintypes.HWND]
user32.IsIconic.argtypes = [wintypes.HWND]
user32.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.SendMessageW.restype = wintypes.LPARAM


def wait_for(process, description, condition):
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Window exited during {description} with {process.returncode}")
        if observed := condition():
            return observed
        time.sleep(POLL_SECONDS)
    raise TimeoutError(description)


def find_window(process):
    windows = []

    @window_callback
    def inspect_window(window, context):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if owner.value == process.pid and user32.IsWindowVisible(window):
            windows.append(window)
        return True

    user32.EnumWindows(inspect_window, 0)
    return windows[0] if windows else None


def locate_button(window, expected):
    bounds = wintypes.RECT()
    if not user32.GetClientRect(window, ctypes.byref(bounds)):
        raise ctypes.WinError(ctypes.get_last_error())
    scale = user32.GetDpiForWindow(window) / BASE_DPI
    index = (HTCLOSE, HTMAXBUTTON, HTMINBUTTON).index(expected)
    offset = round(BUTTON_WIDTH * (index + 0.5) * scale)
    center = wintypes.POINT(bounds.right - offset, round(TITLE_MIDPOINT * scale))
    if not user32.ClientToScreen(window, ctypes.byref(center)):
        raise ctypes.WinError(ctypes.get_last_error())
    coordinates = (center.x & 0xffff) | ((center.y & 0xffff) << 16)
    user32.SendMessageW(window, WM_NCMOUSEMOVE, 0, coordinates)
    hit = user32.SendMessageW(window, WM_NCHITTEST, 0, coordinates)
    return coordinates if hit == expected else None


def click_button(process, window, button):
    position = wait_for(process, f"Win32 caption hit test {button}", lambda: locate_button(window, button))
    user32.SendMessageW(window, WM_NCLBUTTONDOWN, button, position)
    user32.SendMessageW(window, WM_NCLBUTTONUP, button, position)


def verify_controls(process):
    window = wait_for(process, "visible CodeBun window", lambda: find_window(process))
    click_button(process, window, HTMAXBUTTON)
    wait_for(process, "maximize", lambda: user32.IsZoomed(window))
    click_button(process, window, HTMAXBUTTON)
    wait_for(process, "restore from maximized", lambda: not user32.IsZoomed(window))
    click_button(process, window, HTMINBUTTON)
    wait_for(process, "minimize", lambda: user32.IsIconic(window))
    user32.ShowWindowAsync(window, SW_RESTORE)
    wait_for(process, "restore from minimized", lambda: not user32.IsIconic(window))
    click_button(process, window, HTCLOSE)
    if process.wait(timeout=TIMEOUT_SECONDS) != 0:
        raise RuntimeError(f"Abnormal exit {process.returncode}")
    print("Verified right-side Win32 controls, maximize, restore, minimize and close")


def check_window(package):
    executable = package / "Resources/app/native/codebun-ui.exe"
    environment = dict(os.environ, CODEBUN_UI_SIZE="900x640")
    environment.pop("CODEBUN_UI_FRAME", None)
    environment.pop("CODEBUN_UI_ASSETS", None)
    with tempfile.TemporaryDirectory() as directory:
        state = Path(directory) / "window.json"
        state.write_text('{"snapshot":{"welcome":true}}', encoding="utf-8")
        process = subprocess.Popen([executable, "--state", state], env=environment)
        try:
            verify_controls(process)
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=TIMEOUT_SECONDS)


if __name__ == "__main__":
    user32.SetProcessDPIAware()
    check_window(Path(sys.argv[1]).resolve())
