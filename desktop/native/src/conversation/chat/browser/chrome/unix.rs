use std::io::{self, PipeReader, PipeWriter};
use std::os::fd::AsRawFd as _;
use std::os::unix::process::CommandExt as _;
use std::process::{Child, Command, Stdio};
use std::time::Instant;

use super::{EXIT_GRACE, EXIT_POLL};

const COMMAND_PIPE_DESCRIPTOR: libc::c_int = 3;
const REPLY_PIPE_DESCRIPTOR: libc::c_int = 4;
const FIRST_FREE_DESCRIPTOR: libc::c_int = 10;

pub(super) struct BrowserProcess(Child);

pub(super) fn spawn(mut command: Command) -> io::Result<(BrowserProcess, PipeWriter, PipeReader)> {
    let (child_commands, commands) = io::pipe()?;
    let (replies, child_replies) = io::pipe()?;
    let command_descriptor = child_commands.as_raw_fd();
    let reply_descriptor = child_replies.as_raw_fd();
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    unsafe {
        command.pre_exec(move || set_child_pipes(command_descriptor, reply_descriptor));
    }
    Ok((BrowserProcess(command.spawn()?), commands, replies))
}

fn set_child_pipes(command_descriptor: libc::c_int, reply_descriptor: libc::c_int) -> io::Result<()> {
    unsafe {
        let moved_command = libc::fcntl(command_descriptor, libc::F_DUPFD_CLOEXEC, FIRST_FREE_DESCRIPTOR);
        let moved_reply = libc::fcntl(reply_descriptor, libc::F_DUPFD_CLOEXEC, FIRST_FREE_DESCRIPTOR);
        if moved_command < 0
            || moved_reply < 0
            || libc::dup2(moved_command, COMMAND_PIPE_DESCRIPTOR) < 0
            || libc::dup2(moved_reply, REPLY_PIPE_DESCRIPTOR) < 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

impl BrowserProcess {
    fn signal_process_group(&self, signal: libc::c_int) {
        unsafe { libc::kill(-(self.0.id() as libc::pid_t), signal) };
    }

    pub(super) fn shut_down(mut self, profile: super::Profile) {
        self.signal_process_group(libc::SIGTERM);
        std::thread::spawn(move || {
            let deadline = Instant::now() + EXIT_GRACE;
            while matches!(self.0.try_wait(), Ok(None)) && Instant::now() < deadline {
                std::thread::sleep(EXIT_POLL);
            }
            self.signal_process_group(libc::SIGKILL);
            let _ = self.0.wait();
            drop(profile);
        });
    }
}
