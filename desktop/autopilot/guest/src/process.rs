use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const AGENT_UID: libc::uid_t = 1000;
pub(crate) const BROWSER_UID: libc::uid_t = 1001;
pub(crate) const PROJECT_DIRECTORY: &str = "/home/agent/project";
pub(crate) const DISPLAY: &str = ":99";
pub(crate) const ROOT_XAUTHORITY: &str = "/run/autopilot/Xauthority";
pub(crate) const AGENT_XAUTHORITY: &str = "/home/agent/.Xauthority";
pub(crate) const BROWSER_PROFILE: &str = "/home/browser/profile";
pub(crate) const BROWSER_XAUTHORITY: &str = "/home/browser/.Xauthority";
const OUTPUT_LIMIT: usize = 64 * 1024;
const READ_BUFFER_BYTES: usize = 8192;
const DRAIN_READS: usize = 8;
const REAP_INTERVAL: Duration = Duration::from_millis(20);
const PROXY: &str = "socks5h://127.0.0.1:1080";

type ChildStatus = Arc<Mutex<Option<i32>>>;
type Children = Arc<Mutex<HashMap<i32, ChildStatus>>>;

#[derive(Clone)]
pub(crate) struct Processes(Children);

#[derive(Clone)]
pub(crate) struct ManagedProcess {
    pub(crate) pid: i32,
    status: ChildStatus,
}

impl Processes {
    pub(crate) fn start() -> Self {
        let children: Children = Arc::new(Mutex::new(HashMap::new()));
        let registered = children.clone();
        thread::spawn(move || {
            loop {
                if !reap_children(&registered) {
                    thread::sleep(REAP_INTERVAL);
                }
            }
        });
        Self(children)
    }

    pub(crate) fn spawn(&self, command: &mut Command) -> io::Result<(ManagedProcess, Child)> {
        let mut children = self.0.lock().unwrap();
        let child = command.spawn()?;
        let pid = child.id() as i32;
        let status = Arc::new(Mutex::new(None));
        children.insert(pid, status.clone());
        Ok((ManagedProcess { pid, status }, child))
    }
}

fn reap_children(children: &Children) -> bool {
    let mut children = children.lock().unwrap();
    let mut status = 0;
    let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
    if let Some(child) = children.remove(&pid) {
        *child.lock().unwrap() = Some(status);
    }
    pid > 0
}

impl ManagedProcess {
    pub(crate) fn status(&self) -> Option<i32> {
        *self.status.lock().unwrap()
    }

    pub(crate) fn kill_group(&self) {
        unsafe {
            libc::kill(-self.pid, libc::SIGKILL);
        }
    }
}

pub(crate) fn prepare_directories() -> io::Result<()> {
    fs::create_dir_all("/tmp/.X11-unix")?;
    fs::set_permissions("/tmp/.X11-unix", fs::Permissions::from_mode(0o1777))?;
    fs::create_dir_all("/run/autopilot")?;
    fs::set_permissions("/run/autopilot", fs::Permissions::from_mode(0o700))?;
    prepare_home("/home/agent", AGENT_UID)?;
    prepare_home("/home/browser", BROWSER_UID)?;
    prepare_home(BROWSER_PROFILE, BROWSER_UID)?;
    Ok(())
}

fn prepare_home(path: &str, owner: libc::uid_t) -> io::Result<()> {
    fs::create_dir_all(path)?;
    let metadata = fs::metadata(path)?;
    let has_private_mode = metadata.mode() & 0o7777 == 0o700;
    if has_private_mode && metadata.uid() == owner && metadata.gid() == owner {
        return Ok(());
    }
    if !has_private_mode {
        if metadata.uid() != 0 {
            std::os::unix::fs::chown(path, Some(0), None)?;
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    std::os::unix::fs::chown(path, Some(owner), Some(owner))
}

pub(crate) fn set_identity(command: &mut Command, user: libc::uid_t) {
    unsafe {
        command.pre_exec(move || {
            if libc::setgroups(0, std::ptr::null()) == -1
                && libc::getgroups(0, std::ptr::null_mut()) != 0
            {
                return Err(io::Error::last_os_error());
            }
            if libc::setgid(user) == -1 || libc::setuid(user) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

pub(crate) struct Script {
    child: ManagedProcess,
    stdout: Output<ChildStdout>,
    stderr: Output<ChildStderr>,
}

impl Script {
    pub(crate) fn spawn(processes: &Processes, script: &str) -> io::Result<Self> {
        let (child, mut pipes) = processes.spawn(&mut script_command(script))?;
        let stdout = pipes.stdout.take().ok_or(ErrorKind::BrokenPipe)?;
        let stderr = pipes.stderr.take().ok_or(ErrorKind::BrokenPipe)?;
        Ok(Self {
            child,
            stdout: Output::new(stdout)?,
            stderr: Output::new(stderr)?,
        })
    }

    pub(crate) fn drain_in_background(mut self) {
        thread::spawn(move || {
            self.collect_output(None);
        });
    }

    pub(crate) fn collect_report(mut self, timeout_ms: u64) -> Value {
        let has_timed_out = self.collect_output(Some(Duration::from_millis(timeout_ms)));
        let mut report = json!({
            "stdout": self.stdout.decode(), "stderr": self.stderr.decode(),
            "hasTimedOut": has_timed_out, "isTruncated": self.stdout.is_truncated || self.stderr.is_truncated,
        });
        if let Some(status) = self
            .child
            .status()
            .filter(|status| libc::WIFEXITED(*status))
        {
            report["exitCode"] = json!(libc::WEXITSTATUS(status));
        }
        report
    }

    fn collect_output(&mut self, timeout: Option<Duration>) -> bool {
        let started = Instant::now();
        loop {
            let has_more_output = self.stdout.drain_available() | self.stderr.drain_available();
            if self.child.status().is_some() && self.stdout.is_closed && self.stderr.is_closed {
                return false;
            }
            if timeout.is_some_and(|timeout| started.elapsed() >= timeout) {
                self.child.kill_group();
                self.stdout.drain_available();
                self.stderr.drain_available();
                return true;
            }
            if !has_more_output {
                thread::sleep(REAP_INTERVAL);
            }
        }
    }
}

fn script_command(script: &str) -> Command {
    let mut command = Command::new("/bin/bash");
    let directory = if Path::new(PROJECT_DIRECTORY).is_dir() {
        PROJECT_DIRECTORY
    } else {
        "/home/agent"
    };
    command
        .args(["-lc", script])
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", "/home/agent")
        .env("USER", "agent")
        .env("LOGNAME", "agent")
        .env("LANG", "C.UTF-8")
        .env("DISPLAY", DISPLAY)
        .env("XAUTHORITY", AGENT_XAUTHORITY)
        .env("ALL_PROXY", PROXY)
        .env("HTTP_PROXY", PROXY)
        .env("HTTPS_PROXY", PROXY)
        .env("all_proxy", PROXY)
        .env("http_proxy", PROXY)
        .env("https_proxy", PROXY)
        .current_dir(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    set_identity(&mut command, AGENT_UID);
    command
}

struct Output<Pipe> {
    pipe: Pipe,
    bytes: Vec<u8>,
    is_truncated: bool,
    is_closed: bool,
}

impl<Pipe: Read> Output<Pipe> {
    fn new(pipe: Pipe) -> io::Result<Self>
    where
        Pipe: AsRawFd,
    {
        if unsafe { libc::fcntl(pipe.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            pipe,
            bytes: Vec::new(),
            is_truncated: false,
            is_closed: false,
        })
    }

    fn decode(&mut self) -> String {
        let mut text = String::from_utf8_lossy(&self.bytes).into_owned();
        if text.len() > OUTPUT_LIMIT {
            text.truncate(text.floor_char_boundary(OUTPUT_LIMIT));
            self.is_truncated = true;
        }
        text
    }

    fn drain_available(&mut self) -> bool {
        if self.is_closed {
            return false;
        }
        let mut buffer = [0; READ_BUFFER_BYTES];
        for _ in 0..DRAIN_READS {
            match self.pipe.read(&mut buffer) {
                Ok(0) => self.is_closed = true,
                Ok(length) => {
                    let kept = length.min(OUTPUT_LIMIT - self.bytes.len());
                    self.bytes.extend_from_slice(&buffer[..kept]);
                    self.is_truncated |= kept < length;
                    continue;
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => self.is_closed = true,
            }
            return false;
        }
        true
    }
}

pub(crate) fn isolate_guest_process() -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
