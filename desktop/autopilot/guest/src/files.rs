use crate::archive::unpack_archive;
use crate::process::AGENT_UID;
use crate::protocol::HostTarget;
use crate::stream::Stream;
use std::ffi::{CStr, CString, OsStr};
use std::fs::{self, DirBuilder, File};
use std::io::{self, ErrorKind, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_EXPORT_BYTES: u64 = 100_000_000;
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
const RESOLVE_BENEATH: u64 = 0x08;
const AGENT_HOME: &str = "/home/agent";
const TEMP_DIRECTORY: &str = "/tmp";
static NEXT_IMPORT: AtomicU64 = AtomicU64::new(0);
static PROJECT_IMPORT: Mutex<()> = Mutex::new(());

pub(crate) fn transfer(stream: Stream, target: HostTarget) {
    let transferred = match target {
        HostTarget::Import => import_project(&stream),
        HostTarget::Export { path } => export_file(&stream, Path::new(&path)),
    };
    match transferred {
        Ok(()) => {
            let _ = stream.finish();
        }
        Err(error) => stream.abort(match error.kind() {
            ErrorKind::InvalidInput | ErrorKind::InvalidData | ErrorKind::UnexpectedEof => {
                "Invalid archive or path"
            }
            ErrorKind::NotFound => "File not found",
            ErrorKind::PermissionDenied => "File access denied",
            ErrorKind::FileTooLarge => "File exceeds export limit",
            _ => "File transfer failed",
        }),
    }
}

struct ImportDirectory(PathBuf);

impl ImportDirectory {
    fn create() -> io::Result<Self> {
        let sequence = NEXT_IMPORT.fetch_add(1, Ordering::Relaxed);
        let directory = PathBuf::from(format!("/home/.codebun-import-{sequence}"));
        DirBuilder::new().mode(0o700).create(&directory)?;
        Ok(Self(directory))
    }
}

impl Drop for ImportDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn import_project(stream: &Stream) -> io::Result<()> {
    let stage = ImportDirectory::create()?;
    unpack_archive(stream, &stage.0)?;
    let _import = PROJECT_IMPORT.lock().unwrap();
    let home = File::open(AGENT_HOME)?;
    let project = open_project_directory(&home, c"project")?;
    install_entries(&stage.0, &project)
}

fn install_entries(source: &Path, destination: &File) -> io::Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = path_string(&entry.file_name())?;
        if entry.file_type()?.is_dir() {
            let directory = open_project_directory(destination, &name)?;
            install_entries(&entry.path(), &directory)?;
        } else {
            let staged = path_string(entry.path().as_os_str())?;
            check_status(unsafe { libc::chown(staged.as_ptr(), AGENT_UID, AGENT_UID) })?;
            check_status(unsafe {
                libc::renameat(
                    libc::AT_FDCWD,
                    staged.as_ptr(),
                    destination.as_raw_fd(),
                    name.as_ptr(),
                )
            })?;
        }
    }
    Ok(())
}

fn open_project_directory(parent: &File, name: &CStr) -> io::Result<File> {
    let created = unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o755) } == 0;
    if !created && io::Error::last_os_error().kind() != ErrorKind::AlreadyExists {
        return Err(io::Error::last_os_error());
    }
    let directory = open_relative(
        parent,
        name,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
    )?;
    if created {
        check_status(unsafe { libc::fchown(directory.as_raw_fd(), AGENT_UID, AGENT_UID) })?;
    }
    Ok(directory.into())
}

fn export_location(path: &Path) -> io::Result<(&'static str, PathBuf)> {
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|component| component == Component::ParentDir)
    {
        return Err(ErrorKind::InvalidInput.into());
    }
    if !path.is_absolute() {
        return Ok((AGENT_HOME, Path::new("project").join(path)));
    }
    for directory in [AGENT_HOME, TEMP_DIRECTORY] {
        if let Ok(relative) = path.strip_prefix(directory) {
            return Ok((directory, relative.to_owned()));
        }
    }
    Err(ErrorKind::PermissionDenied.into())
}

fn export_file(stream: &Stream, path: &Path) -> io::Result<()> {
    let (base, relative) = export_location(path)?;
    let path = path_string(relative.as_os_str())?;
    let file = open_as_agent(base, &path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(ErrorKind::InvalidInput.into());
    }
    if metadata.len() > MAX_EXPORT_BYTES {
        return Err(ErrorKind::FileTooLarge.into());
    }
    let length = metadata.len();
    if io::copy(&mut file.take(length), &mut &*stream)? != length {
        return Err(ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

fn open_as_agent(base: &str, path: &CStr) -> io::Result<File> {
    let previous_group = unsafe { libc::setfsgid(AGENT_UID) } as libc::gid_t;
    let previous_user = unsafe { libc::setfsuid(AGENT_UID) } as libc::uid_t;
    let opened = if unsafe { libc::setfsuid(AGENT_UID) } as libc::uid_t == AGENT_UID {
        File::open(base)
            .and_then(|base| open_relative(&base, path, libc::O_RDONLY | libc::O_NONBLOCK))
    } else {
        Err(ErrorKind::PermissionDenied.into())
    };
    unsafe {
        libc::setfsuid(previous_user);
        libc::setfsgid(previous_group);
    }
    opened.map(File::from)
}

#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

fn open_relative(directory: &File, path: &CStr, flags: i32) -> io::Result<OwnedFd> {
    let how = OpenHow {
        flags: (flags | libc::O_CLOEXEC) as u64,
        mode: 0,
        resolve: RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS,
    };
    let descriptor = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            directory.as_raw_fd(),
            path.as_ptr(),
            &how,
            size_of::<OpenHow>(),
        )
    } as i32;
    check_status(descriptor)?;
    Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
}

fn path_string(path: &OsStr) -> io::Result<CString> {
    CString::new(path.as_bytes()).map_err(|_| ErrorKind::InvalidInput.into())
}

fn check_status(status: i32) -> io::Result<()> {
    if status < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confines_exports_to_the_project_home_and_temporary_directory() {
        assert_eq!(
            export_location(Path::new("src/main.rs")).unwrap(),
            (AGENT_HOME, PathBuf::from("project/src/main.rs"))
        );
        assert_eq!(
            export_location(Path::new("/tmp/report")).unwrap(),
            (TEMP_DIRECTORY, PathBuf::from("report"))
        );
        for path in [
            "/etc/passwd",
            "/home/browser/profile",
            "/home/agent-copy/file",
            "/tmp/../etc/passwd",
            "../file",
        ] {
            assert!(export_location(Path::new(path)).is_err());
        }
    }

    #[test]
    fn rejects_symlinks_that_escape_a_directory_descriptor() {
        let temp =
            std::env::temp_dir().join(format!("codebun-guest-export-test-{}", std::process::id()));
        fs::create_dir(&temp).unwrap();
        let cleanup = ImportDirectory(temp);
        fs::write(cleanup.0.join("inside"), b"inside").unwrap();
        std::os::unix::fs::symlink("inside", cleanup.0.join("local")).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", cleanup.0.join("outside")).unwrap();
        let directory = File::open(&cleanup.0).unwrap();
        assert!(open_relative(&directory, c"local", libc::O_RDONLY).is_ok());
        assert!(open_relative(&directory, c"outside", libc::O_RDONLY).is_err());
    }
}
