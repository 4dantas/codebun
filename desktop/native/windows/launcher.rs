#![cfg_attr(windows, windows_subsystem = "windows")]

use std::env;
use std::io;
use std::process::{Command, ExitCode};

fn launch_desktop() -> io::Result<()> {
    let executable = env::current_exe()?;
    let package = executable
        .parent()
        .ok_or_else(|| io::Error::other("Missing CodeBun directory"))?;
    let host = package.join("Resources/app/bun/native.js");
    let interface = package.join("Resources/app/native/codebun-ui.exe");
    if !host.is_file() || !interface.is_file() {
        return Err(io::Error::other(
            "Extract the entire CodeBun ZIP before starting the app.",
        ));
    }
    let mut runtime = Command::new(package.join("bin/bun.exe"));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        runtime.creation_flags(CREATE_NO_WINDOW);
    }
    runtime.arg(host).args(env::args_os().skip(1)).spawn()?;
    Ok(())
}

fn main() -> ExitCode {
    let Err(error) = launch_desktop() else {
        return ExitCode::SUCCESS;
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MessageBoxW};
        let message: Vec<u16> = format!("Could not start CodeBun.\n{error}\0")
            .encode_utf16()
            .collect();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                message.as_ptr(),
                windows_sys::w!("CodeBun"),
                MB_ICONERROR,
            )
        };
    }
    #[cfg(not(windows))]
    eprintln!("{error}");
    ExitCode::FAILURE
}
