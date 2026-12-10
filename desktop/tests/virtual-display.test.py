import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "desktop/scripts"

SESSION = {
    "DISPLAY": ":user-desktop", "WAYLAND_DISPLAY": "wayland-user-desktop",
    "WAYLAND_SOCKET": "123", "GDK_BACKEND": "wayland,x11", "GDK_DISPLAY": ":user",
    "XAUTHORITY": "/user/auth", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/user/bus",
    "DBUS_STARTER_ADDRESS": "unix:path=/user/bus", "DBUS_STARTER_BUS_TYPE": "session",
    "AT_SPI_BUS_ADDRESS": "unix:path=/user/a11y", "XDG_RUNTIME_DIR": "/user/runtime",
}


def is_process_dead(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().split(") ", 1)[1].startswith("Z")
    except FileNotFoundError:
        return True


@unittest.skipUnless(sys.platform.startswith("linux"), "the virtual display targets Linux")
class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="codebun-bootstrap-test-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.records = self.root / "services.jsonl"
        self.bin = self.root / "bin"
        self.bin.mkdir()
        source = f"#!{sys.executable}\n" + '''
import json, os, pathlib, sys, time
record = pathlib.Path(os.environ["BOOTSTRAP_TEST_RECORD"])
with record.open("a") as records_file:
    records_file.write(json.dumps({"pid": os.getpid(), "env": dict(os.environ), "argv": sys.argv}) + "\\n")
if pathlib.Path(sys.argv[0]).name == "dbus-daemon":
    print("unix:path=/private/test-bus", flush=True)
else:
    if os.environ.get("BOOTSTRAP_TEST_FAIL"):
        sys.exit(1)
    os.write(int(sys.argv[sys.argv.index("-displayfd") + 1]), b"4321\\n")
    if os.fork() == 0:
        with record.open("a") as records_file:
            records_file.write(json.dumps({"pid": os.getpid()}) + "\\n")
while True:
    time.sleep(1)
'''
        for name in ("dbus-daemon", "Xvfb"):
            path = self.bin / name
            path.write_text(source)
            path.chmod(0o700)
        self.runner = self.root / "runner.py"
        self.runner.write_text(
            f"import sys;sys.path.insert(0,{str(SCRIPTS)!r})\n"
            "from virtual_display import bootstrap\n"
            "backend=bootstrap()\n"
            "import json,os,pathlib,time\n"
            "print(json.dumps({'backend':backend,'env':dict(os.environ),'pid':os.getpid(),"
            "'mode':pathlib.Path(os.environ['XDG_RUNTIME_DIR']).stat().st_mode & 0o777}),flush=True)\n"
            "if os.environ.get('BOOTSTRAP_TEST_WAIT'):time.sleep(120)\n"
            "sys.exit(int(os.environ.get('BOOTSTRAP_TEST_EXIT','0')))\n"
        )
        self.env = {**os.environ, **SESSION, "PATH": str(self.bin),
                    "CODEBUN_VIRTUAL_DISPLAY": "xvfb", "BOOTSTRAP_TEST_RECORD": str(self.records)}

    def run_bootstrap(self, **env):
        return subprocess.run([sys.executable, str(self.runner)], env={**self.env, **env},
                              capture_output=True, text=True, timeout=15)

    def assert_clean(self):
        records = [json.loads(line) for line in self.records.read_text().splitlines()]
        for record in records:
            self.assertTrue(is_process_dead(record["pid"]), f"owned PID {record['pid']} survived cleanup")
        return records

    def test_scrubs_session_before_starting_services_and_child(self):
        bootstrap_process = self.run_bootstrap()
        self.assertEqual(bootstrap_process.returncode, 0, bootstrap_process.stderr)
        self.assertIn("[virtual-display] xvfb", bootstrap_process.stderr)
        child = json.loads(bootstrap_process.stdout)
        self.assertEqual(child["backend"], "xvfb")
        self.assertEqual(child["mode"], 0o700)
        self.assertEqual(child["env"]["DISPLAY"], ":4321")
        self.assertEqual(child["env"]["GDK_BACKEND"], "x11")
        self.assertEqual(child["env"]["GIO_USE_VFS"], "local")
        self.assertEqual(child["env"]["GSETTINGS_BACKEND"], "memory")
        self.assertFalse(Path(child["env"]["XDG_RUNTIME_DIR"]).exists())
        self.assertTrue(is_process_dead(child["pid"]))
        for key, value in SESSION.items():
            self.assertNotEqual(child["env"].get(key), value, key)
        records = self.assert_clean()
        services = [record for record in records if "env" in record]
        self.assertEqual(len(services), 2)
        for service in services:
            self.assertNotIn("DISPLAY", service["env"])
            self.assertNotIn("WAYLAND_DISPLAY", service["env"])
            self.assertEqual(service["env"]["XDG_RUNTIME_DIR"], child["env"]["XDG_RUNTIME_DIR"])
        self.assertIn("-nolisten", services[1]["argv"])
        self.assertTrue(any(arg.startswith("--config-file=") for arg in services[0]["argv"]))

    def test_sessions_get_distinct_private_runtimes(self):
        first, second = self.run_bootstrap(), self.run_bootstrap()
        self.assertEqual((first.returncode, second.returncode), (0, 0))
        self.assertNotEqual(json.loads(first.stdout)["env"]["XDG_RUNTIME_DIR"],
                            json.loads(second.stdout)["env"]["XDG_RUNTIME_DIR"])
        self.assert_clean()

    def test_preserves_fixture_failure_status_and_cleans_up(self):
        bootstrap_process = self.run_bootstrap(BOOTSTRAP_TEST_EXIT="42")
        self.assertEqual(bootstrap_process.returncode, 42, bootstrap_process.stderr)
        self.assert_clean()

    def test_failed_virtual_server_never_runs_fixture_or_falls_back(self):
        bootstrap_process = self.run_bootstrap(BOOTSTRAP_TEST_FAIL="1")
        self.assertEqual(bootstrap_process.returncode, 77, bootstrap_process.stderr)
        self.assertEqual(bootstrap_process.stdout, "")
        self.assertIn("SKIP: isolated display unavailable", bootstrap_process.stderr)
        self.assert_clean()

    def test_backend_setting_cannot_select_visible_session(self):
        bootstrap_process = self.run_bootstrap(CODEBUN_VIRTUAL_DISPLAY="visible")
        self.assertEqual(bootstrap_process.returncode, 77)
        self.assertEqual(bootstrap_process.stdout, "")
        self.assertFalse(self.records.exists())

    def test_sigterm_cleans_only_owned_groups(self):
        unrelated = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(120)"], start_new_session=True)
        child = subprocess.Popen([sys.executable, str(self.runner)], env={**self.env, "BOOTSTRAP_TEST_WAIT": "1"},
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            report = json.loads(child.stdout.readline())
            child.send_signal(signal.SIGTERM)
            _, stderr = child.communicate(timeout=10)
            self.assertEqual(child.returncode, 143, stderr)
            self.assertTrue(is_process_dead(report["pid"]))
            self.assertFalse(Path(report["env"]["XDG_RUNTIME_DIR"]).exists())
            self.assert_clean()
            self.assertIsNone(unrelated.poll())
        finally:
            if child.poll() is None:
                child.terminate()
                child.communicate(timeout=10)
            unrelated.terminate()
            unrelated.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
