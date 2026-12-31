import ctypes
import subprocess
import time

from session import PRIVATE_DISPLAY_SIZE, open_xwayland_connection

APP_CONTENT_SIZE = (1360, 860)
CLIENT_SHADOW = 20
EXPECTED_VIEWPORT = (APP_CONTENT_SIZE[0] + 2 * CLIENT_SHADOW, APP_CONTENT_SIZE[1] + 2 * CLIENT_SHADOW)
X_CLIENT_MESSAGE = 33
NET_WM_STATE_REMOVE = 0
SOURCE_APPLICATION = 1
SUBSTRUCTURE_NOTIFY_AND_REDIRECT_MASK = (1 << 19) | (1 << 20)
REVERT_TO_PARENT = 2
CURRENT_TIME = 0


def wait_until(check_window, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if window_status := check_window():
            return window_status
        time.sleep(.1)
    raise TimeoutError("timed out waiting for the window")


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
