use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};
use std::process::Command;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
};

use super::{EXIT_GRACE, Profile};

pub(super) struct BrowserProcess {
    process: OwnedHandle,
    job: OwnedHandle,
}

pub(super) fn spawn(mut command: Command) -> io::Result<(BrowserProcess, File, File)> {
    let (child_commands, commands) = create_pipe()?;
    let (replies, child_replies) = create_pipe()?;
    let child_handles = [child_commands.as_raw_handle(), child_replies.as_raw_handle()];
    for handle in child_handles {
        check_win32_call(unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) })?;
    }
    let [input, output] = child_handles.map(|handle| handle as usize as u32);
    command.arg(format!("--remote-debugging-io-pipes={input},{output}"));
    let process = spawn_with_pipes(&command, &child_handles)?;
    Ok((process, File::from(commands), File::from(replies)))
}

fn create_pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let (mut reader, mut writer) = (null_mut(), null_mut());
    check_win32_call(unsafe { CreatePipe(&mut reader, &mut writer, null(), 0) })?;
    Ok(unsafe { (OwnedHandle::from_raw_handle(reader), OwnedHandle::from_raw_handle(writer)) })
}

fn create_browser_job() -> io::Result<OwnedHandle> {
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check_win32_call(unsafe {
        SetInformationJobObject(job.as_raw_handle(), JobObjectExtendedLimitInformation,
            (&raw const limits).cast(), size_of_val(&limits) as u32)
    })?;
    Ok(job)
}

fn spawn_with_pipes(command: &Command, child_handles: &[HANDLE; 2]) -> io::Result<BrowserProcess> {
    let job = create_browser_job()?;
    let jobs = [job.as_raw_handle()];
    let mut attributes = ProcessAttributes::for_browser(child_handles, &jobs)?;
    let executable: Vec<u16> = command.get_program().encode_wide().chain([0]).collect();
    let mut command_line = encode_command_line(command);
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = attributes.as_mut_ptr();
    let mut process = PROCESS_INFORMATION::default();
    check_win32_call(unsafe {
        CreateProcessW(
            executable.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null(),
            null(),
            &startup.StartupInfo,
            &mut process,
        )
    })?;
    let _thread = unsafe { OwnedHandle::from_raw_handle(process.hThread) };
    Ok(BrowserProcess { process: unsafe { OwnedHandle::from_raw_handle(process.hProcess) }, job })
}

fn encode_command_line(command: &Command) -> Vec<u16> {
    let mut command_line = Vec::new();
    for argument in std::iter::once(command.get_program()).chain(command.get_args()) {
        if !command_line.is_empty() {
            command_line.push(u16::from(b' '));
        }
        append_quoted_argument(&mut command_line, argument);
    }
    command_line.push(0);
    command_line
}

fn append_quoted_argument(command_line: &mut Vec<u16>, argument: &OsStr) {
    const QUOTE: u16 = b'"' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    command_line.push(QUOTE);
    let mut backslashes = 0;
    for character in argument.encode_wide() {
        if character == BACKSLASH {
            backslashes += 1;
            continue;
        }
        if character == QUOTE {
            backslashes = 2 * backslashes + 1;
        }
        command_line.extend(std::iter::repeat_n(BACKSLASH, backslashes));
        backslashes = 0;
        command_line.push(character);
    }
    command_line.extend(std::iter::repeat_n(BACKSLASH, 2 * backslashes));
    command_line.push(QUOTE);
}

struct ProcessAttributes(Vec<usize>);

impl ProcessAttributes {
    fn for_browser(handles: &[HANDLE; 2], jobs: &[HANDLE; 1]) -> io::Result<Self> {
        let handle_lists: [(u32, &[HANDLE]); 2] = [
            (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles),
            (PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs),
        ];
        let count = handle_lists.len() as u32;
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes) };
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        check_win32_call(unsafe { InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut bytes) })?;
        let mut attributes = Self(storage);
        for (attribute, list) in handle_lists {
            check_win32_call(unsafe {
                UpdateProcThreadAttribute(attributes.as_mut_ptr(), 0, attribute as usize,
                    list.as_ptr().cast(), size_of_val(list), null_mut(), null())
            })?;
        }
        Ok(attributes)
    }

    fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
}

impl Drop for ProcessAttributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.as_mut_ptr()) };
    }
}

fn check_win32_call(status: i32) -> io::Result<()> {
    if status == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

impl BrowserProcess {
    pub(super) fn shut_down(self, profile: Profile) {
        std::thread::spawn(move || {
            let BrowserProcess { process, job } = self;
            unsafe {
                WaitForSingleObject(process.as_raw_handle(), EXIT_GRACE.as_millis() as u32);
                drop(job);
                WaitForSingleObject(process.as_raw_handle(), INFINITE);
            }
            drop(profile);
        });
    }
}
