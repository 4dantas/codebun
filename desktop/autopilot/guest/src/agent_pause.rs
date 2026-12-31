use crate::process::AGENT_UID;
use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

const PAUSE_TIMEOUT: Duration = Duration::from_secs(1);
const SCAN_INTERVAL: Duration = Duration::from_millis(10);

pub(crate) struct AgentPause {
    stopped: HashMap<libc::pid_t, OwnedFd>,
    should_resume: bool,
}

impl AgentPause {
    pub(crate) fn freeze() -> io::Result<Self> {
        let mut paused = Self {
            stopped: HashMap::new(),
            should_resume: true,
        };
        let deadline = Instant::now() + PAUSE_TIMEOUT;
        let mut saw_quiet_scan = false;
        while Instant::now() < deadline {
            let is_quiet = paused.scan(deadline)?;
            if is_quiet && saw_quiet_scan && Instant::now() < deadline {
                return Ok(paused);
            }
            saw_quiet_scan = is_quiet;
            thread::sleep(SCAN_INTERVAL);
        }
        Err(ErrorKind::TimedOut.into())
    }

    fn scan(&mut self, deadline: Instant) -> io::Result<bool> {
        let mut is_quiet = true;
        self.stopped
            .retain(|_, process| matches!(signal_process(process, 0), Ok(true)));
        for entry in fs::read_dir("/proc")? {
            if Instant::now() >= deadline {
                return Err(ErrorKind::TimedOut.into());
            }
            let entry = entry?;
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse().ok())
            else {
                continue;
            };
            if !is_agent(&entry.path())? {
                continue;
            }
            if let std::collections::hash_map::Entry::Vacant(slot) = self.stopped.entry(pid) {
                let Some(process) = stop_agent(pid, &entry.path())? else {
                    continue;
                };
                slot.insert(process);
                is_quiet = false;
            }
            if !are_threads_stopped(&entry.path(), deadline)? {
                is_quiet = false;
            }
        }
        Ok(is_quiet)
    }

    pub(crate) fn keep_frozen(mut self) {
        self.should_resume = false;
    }
}

impl Drop for AgentPause {
    fn drop(&mut self) {
        if self.should_resume {
            for process in self.stopped.values() {
                let _ = signal_process(process, libc::SIGCONT);
            }
        }
    }
}

fn stop_agent(pid: libc::pid_t, path: &Path) -> io::Result<Option<OwnedFd>> {
    let Some(process) = open_process(pid)? else {
        return Ok(None);
    };
    if !is_agent(path)? || !signal_process(&process, libc::SIGSTOP)? {
        return Ok(None);
    }
    Ok(Some(process))
}

fn is_agent(process: &Path) -> io::Result<bool> {
    let Some(status) = read_status(process)? else {
        return Ok(false);
    };
    let uid = status
        .lines()
        .find_map(|line| line.strip_prefix("Uid:"))
        .and_then(|uids| uids.split_whitespace().nth(1))
        .and_then(|uid| uid.parse::<libc::uid_t>().ok());
    Ok(uid == Some(AGENT_UID))
}

fn are_threads_stopped(process: &Path, deadline: Instant) -> io::Result<bool> {
    let threads = match fs::read_dir(process.join("task")) {
        Ok(threads) => threads,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(true),
        Err(error) => return Err(error),
    };
    for thread in threads {
        if Instant::now() >= deadline {
            return Err(ErrorKind::TimedOut.into());
        }
        if let Some(status) = read_status(&thread?.path())? {
            let state = status
                .lines()
                .find_map(|line| line.strip_prefix("State:"))
                .and_then(|state| state.split_whitespace().next());
            if !matches!(state, Some("T" | "Z" | "X")) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn read_status(process: &Path) -> io::Result<Option<String>> {
    match fs::read(process.join("status")) {
        Ok(status) => Ok(Some(String::from_utf8_lossy(&status).into_owned())),
        Err(error)
            if error.kind() == ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn open_process(pid: libc::pid_t) -> io::Result<Option<OwnedFd>> {
    let descriptor = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as libc::c_int;
    if descriptor >= 0 {
        return Ok(Some(unsafe { OwnedFd::from_raw_fd(descriptor) }));
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        Ok(None)
    } else {
        Err(error)
    }
}

fn signal_process(process: &OwnedFd, signal: libc::c_int) -> io::Result<bool> {
    let status = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            process.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if status == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        Ok(false)
    } else {
        Err(error)
    }
}
