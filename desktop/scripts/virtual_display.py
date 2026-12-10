import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from xml.sax.saxutils import escape

_active_backend = None
_SESSION_KEYS = (
    "DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "GDK_BACKEND", "GDK_DISPLAY",
    "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "DBUS_STARTER_ADDRESS",
    "DBUS_STARTER_BUS_TYPE", "AT_SPI_BUS_ADDRESS", "XDG_SESSION_TYPE",
)


class DisplayUnavailable(RuntimeError):
    pass


def _environment(runtime):
    env = {key: value for key, value in os.environ.items() if key not in _SESSION_KEYS}
    env.update(XDG_RUNTIME_DIR=runtime, GTK_USE_PORTAL="0", NO_AT_BRIDGE="1",
               GTK_A11Y="none", GIO_USE_VFS="local", GIO_USE_VOLUME_MONITOR="unix",
               GSETTINGS_BACKEND="memory", XDG_CONFIG_HOME=f"{runtime}/config",
               XDG_CACHE_HOME=f"{runtime}/cache", XDG_DATA_HOME=f"{runtime}/data")
    return env


def _line(stream, process, timeout=8):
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


def _stop(process):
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


class VirtualDisplay:
    def __init__(self, size, accelerated=False, *, xwayland=False):
        requested = os.environ.get("CODEBUN_VIRTUAL_DISPLAY", "auto")
        candidates = ("mutter", "xvfb") if accelerated else ("xvfb", "mutter")
        if requested != "auto":
            if requested not in candidates:
                raise DisplayUnavailable("CODEBUN_VIRTUAL_DISPLAY must be auto, xvfb or mutter")
            candidates = (requested,)
        self.backend = next((name for name in candidates if shutil.which("Xvfb" if name == "xvfb" else name)), None)
        if not self.backend or not shutil.which("dbus-daemon"):
            raise DisplayUnavailable("install Xvfb or mutter (headless), and dbus-daemon; refusing the desktop session")
        self.size = size
        self.xwayland = xwayland
        self.processes = []
        self.directory = None

    def spawn(self, command, **kwargs):
        process = subprocess.Popen(command, env=self.env, start_new_session=True, **kwargs)
        self.processes.append(process)
        return process

    def __enter__(self):
        self.directory = tempfile.TemporaryDirectory(prefix="codebun-display-")
        self.env = _environment(self.directory.name)
        self.log = tempfile.TemporaryFile()
        try:
            config = Path(self.directory.name, "bus.conf")
            config.write_text(
                "<busconfig><type>session</type><auth>EXTERNAL</auth><listen>unix:path="
                + escape(str(Path(self.directory.name, "bus")))
                + "</listen><policy context='default'><allow send_destination='*'/>"
                "<allow receive_sender='*'/><allow own='*'/></policy></busconfig>"
            )
            bus = self.spawn(["dbus-daemon", f"--config-file={config}", "--nofork", "--print-address=1"],
                             stdout=subprocess.PIPE, stderr=self.log)
            try:
                self.env["DBUS_SESSION_BUS_ADDRESS"] = _line(bus.stdout, bus)
            finally:
                bus.stdout.close()
            width, height = self.size
            if self.backend == "xvfb":
                read_fd, write_fd = os.pipe()
                with os.fdopen(read_fd, "rb") as ready:
                    try:
                        display = self.spawn(["Xvfb", "-displayfd", str(write_fd), "-screen", "0",
                                              f"{width}x{height}x24", "-nolisten", "tcp", "-noreset"],
                                             pass_fds=(write_fd,), stdout=self.log, stderr=self.log)
                    finally:
                        os.close(write_fd)
                    number = _line(ready, display)
                    if not number.isdigit():
                        raise DisplayUnavailable("Xvfb returned an invalid display number")
                self.env.update(DISPLAY=f":{number}", GDK_BACKEND="x11", XDG_SESSION_TYPE="x11")
            else:
                name = "wayland-codebun"
                display = self.spawn(["mutter", "--headless", "--wayland",
                                      *([] if self.xwayland else ["--no-x11"]),
                                      "--virtual-monitor", f"{width}x{height}", "--wayland-display", name],
                                     stdout=self.log, stderr=self.log)
                path = Path(self.directory.name, name)
                deadline = time.monotonic() + 8
                while not path.is_socket():
                    if display.poll() is not None or time.monotonic() > deadline:
                        raise DisplayUnavailable("mutter headless did not publish its private Wayland socket")
                    time.sleep(0.05)
                with socket.socket(socket.AF_UNIX) as probe:
                    probe.settimeout(1)
                    probe.connect(str(path))
                self.env.update(WAYLAND_DISPLAY=name, GDK_BACKEND="wayland", XDG_SESSION_TYPE="wayland")
                if self.xwayland:
                    deadline = time.monotonic() + 8
                    while True:
                        self.log.seek(0)
                        x11 = re.search(rb"Using public X11 display (:\d+)", self.log.read())
                        authority = next(Path(self.directory.name).glob(".mutter-Xwaylandauth.*"), None)
                        if x11 and authority:
                            break
                        if display.poll() is not None or time.monotonic() > deadline:
                            raise DisplayUnavailable("mutter did not publish a private XWayland display and cookie")
                        time.sleep(0.05)
                    self.env.update(DISPLAY=x11[1].decode(), XAUTHORITY=str(authority), GDK_BACKEND="x11")
            if display.poll() is not None or bus.poll() is not None:
                raise DisplayUnavailable("virtual display service exited during startup")
            print(f"[virtual-display] {self.backend} in private runtime {self.directory.name}", file=sys.stderr, flush=True)
            return self
        except Exception as error:
            self.log.seek(0)
            detail = self.log.read()[-3000:].decode(errors="replace")
            self.__exit__(None, None, None)
            raise DisplayUnavailable(f"{error}\n{detail}".strip()) from error
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        for process in reversed(self.processes):
            _stop(process)
        self.processes.clear()
        if self.directory:
            self.directory.cleanup()
        self.log.close()


def bootstrap(size=(1440, 1000), *, accelerated=False):
    if _active_backend is not None:
        return _active_backend

    def interrupted(signum, _frame):
        raise SystemExit(128 + signum)

    previous = {sig: signal.signal(sig, interrupted) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        try:
            session = VirtualDisplay(size, accelerated)
            session.__enter__()
        except (DisplayUnavailable, OSError) as error:
            print(f"SKIP: isolated display unavailable: {error}", file=sys.stderr, flush=True)
            raise SystemExit(77)
        try:
            driver = (
                "import runpy,sys;sys.path.insert(0,sys.argv.pop(1));"
                "import virtual_display;virtual_display._active_backend=sys.argv.pop(1);"
                "sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0],run_name='__main__')"
            )
            child = session.spawn([sys.executable, "-c", driver, str(Path(__file__).parent),
                                   session.backend, str(Path(sys.argv[0]).resolve()), *sys.argv[1:]])
            code = child.wait()
        finally:
            session.__exit__(None, None, None)
        raise SystemExit(code if code >= 0 else 128 - code)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
