use crate::process::{
    BROWSER_PROFILE, BROWSER_UID, BROWSER_XAUTHORITY, DISPLAY, ManagedProcess, Processes,
    set_identity,
};
use serde_json::{Value, json};
use std::fs;
use std::io::{self, BufRead, BufReader, ErrorKind, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MAX_CDP_MESSAGE: u64 = 12 * 1024 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(12);
const FIRST_SAFE_DESCRIPTOR: i32 = 5;
const CHROMIUM_READ_DESCRIPTOR: i32 = 3;
const CHROMIUM_WRITE_DESCRIPTOR: i32 = 4;

pub(super) struct DebugPipe {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
    next_command: u64,
    pending_message: Vec<u8>,
}

impl DebugPipe {
    pub(super) fn launch(processes: &Processes) -> io::Result<(Self, ManagedProcess)> {
        remove_stale_profile_locks()?;
        let (writer, browser_read) = UnixStream::pair()?;
        let (reader, browser_write) = UnixStream::pair()?;
        let mut command = chromium_command();
        connect_descriptors(&mut command, browser_read, browser_write)?;
        let (browser, _) = processes.spawn(&mut command)?;
        writer.set_write_timeout(Some(COMMAND_TIMEOUT))?;
        Ok((
            Self {
                writer,
                reader: BufReader::new(reader),
                next_command: 1,
                pending_message: Vec::new(),
            },
            browser,
        ))
    }

    pub(super) fn issue(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
        deadline: Instant,
    ) -> io::Result<Value> {
        let id = self.next_command;
        self.next_command += 1;
        let mut command = json!({"id": id, "method": method, "params": params});
        if let Some(session) = session {
            command["sessionId"] = json!(session);
        }
        let mut message = serde_json::to_vec(&command)?;
        message.push(0);
        self.writer
            .set_write_timeout(Some(remaining_time(deadline)?))?;
        self.writer.write_all(&message)?;
        loop {
            let message = self.read_message(deadline)?;
            if message["id"].as_u64() != Some(id) {
                continue;
            }
            if message.get("error").is_some() {
                return Err(ErrorKind::InvalidData.into());
            }
            return message
                .get("result")
                .cloned()
                .ok_or_else(|| ErrorKind::InvalidData.into());
        }
    }

    fn read_message(&mut self, deadline: Instant) -> io::Result<Value> {
        loop {
            self.reader
                .get_ref()
                .set_read_timeout(Some(remaining_time(deadline)?))?;
            let available = self.reader.fill_buf()?;
            if available.is_empty() {
                return Err(ErrorKind::UnexpectedEof.into());
            }
            let terminator = available.iter().position(|byte| *byte == 0);
            let length = terminator.map_or(available.len(), |index| index + 1);
            if self.pending_message.len() as u64 + length as u64 > MAX_CDP_MESSAGE {
                return Err(ErrorKind::InvalidData.into());
            }
            self.pending_message.extend_from_slice(&available[..length]);
            self.reader.consume(length);
            if terminator.is_some() {
                let mut bytes = std::mem::take(&mut self.pending_message);
                bytes.pop();
                return serde_json::from_slice(&bytes).map_err(|_| ErrorKind::InvalidData.into());
            }
        }
    }
}

fn remaining_time(deadline: Instant) -> io::Result<Duration> {
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .min(COMMAND_TIMEOUT);
    if remaining.is_zero() {
        Err(ErrorKind::TimedOut.into())
    } else {
        Ok(remaining)
    }
}

fn remove_stale_profile_locks() -> io::Result<()> {
    for name in ["SingletonLock", "SingletonCookie", "SingletonSocket"] {
        let lock = Path::new(BROWSER_PROFILE).join(name);
        if let Err(error) = fs::remove_file(lock)
            && error.kind() != ErrorKind::NotFound
        {
            return Err(error);
        }
    }
    Ok(())
}

fn chromium_command() -> Command {
    let mut command = Command::new("/usr/bin/chromium");
    command
        .args([
            "--remote-debugging-pipe",
            "--custom-devtools-frontend=file:///usr/share/codebun/autopilot-devtools",
            "--proxy-server=socks5://127.0.0.1:1080",
            "--proxy-bypass-list=<-loopback>",
            "--no-first-run",
            "--hide-crash-restore-bubble",
            "--no-default-browser-check",
            "--disable-quic",
            "--disable-features=BackForwardCache",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--password-store=basic",
            "--user-data-dir=/home/browser/profile",
            "--start-maximized",
            "about:blank",
        ])
        .env_clear()
        .env("HOME", "/home/browser")
        .env("USER", "browser")
        .env("LOGNAME", "browser")
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("DISPLAY", DISPLAY)
        .env("XAUTHORITY", BROWSER_XAUTHORITY)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    set_identity(&mut command, BROWSER_UID);
    command
}

fn connect_descriptors(
    command: &mut Command,
    read: UnixStream,
    write: UnixStream,
) -> io::Result<()> {
    let read = duplicate_descriptor(&read)?;
    let write = duplicate_descriptor(&write)?;
    unsafe {
        command.pre_exec(move || {
            if libc::dup2(read.as_raw_fd(), CHROMIUM_READ_DESCRIPTOR) == -1
                || libc::dup2(write.as_raw_fd(), CHROMIUM_WRITE_DESCRIPTOR) == -1
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

fn duplicate_descriptor(socket: &UnixStream) -> io::Result<OwnedFd> {
    let descriptor = unsafe {
        libc::fcntl(
            socket.as_raw_fd(),
            libc::F_DUPFD_CLOEXEC,
            FIRST_SAFE_DESCRIPTOR,
        )
    };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
}
