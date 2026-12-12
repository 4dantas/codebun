use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

pub(super) struct Profile {
    pub(super) directory: PathBuf,
    _lock: File,
}

#[cfg(target_os = "linux")]
pub(super) fn cache_directory() -> Option<PathBuf> {
    std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
}

#[cfg(target_os = "macos")]
pub(super) fn cache_directory() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Caches"))
}

#[cfg(windows)]
pub(super) fn cache_directory() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
}

impl Profile {
    pub(super) fn claim(cache: &Path) -> io::Result<Self> {
        for slot in 0.. {
            let name = if slot == 0 {
                "browser".to_owned()
            } else {
                format!("browser-{slot}")
            };
            let directory = cache.join("codebun").join(name);
            std::fs::create_dir_all(&directory)?;
            let lock = OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(directory.join(".codebun-profile.lock"))?;
            match lock.try_lock() {
                Ok(()) => {
                    #[cfg(unix)]
                    if is_locked_by_chrome(&directory) {
                        continue;
                    }
                    return Ok(Self { directory, _lock: lock });
                }
                Err(TryLockError::WouldBlock) => continue,
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        unreachable!("browser profile slots are unbounded")
    }
}

#[cfg(unix)]
fn is_locked_by_chrome(profile: &Path) -> bool {
    let Ok(owner) = std::fs::read_link(profile.join("SingletonLock")) else {
        return false;
    };
    let owner = owner.to_string_lossy();
    let process_id = owner.rsplit('-').next().and_then(|pid| pid.parse::<libc::pid_t>().ok());
    process_id.is_some_and(|pid| pid > 0 && is_running(pid))
}

#[cfg(target_os = "linux")]
fn is_running(process_id: libc::pid_t) -> bool {
    Path::new("/proc").join(process_id.to_string()).exists()
}

#[cfg(target_os = "macos")]
fn is_running(process_id: libc::pid_t) -> bool {
    unsafe { libc::kill(process_id, 0) == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

#[cfg(test)]
mod tests {
    use super::Profile;

    #[test]
    fn concurrent_browsers_get_their_own_profile_and_a_released_one_is_reused() {
        let cache = tempfile::tempdir().unwrap();
        let first = Profile::claim(cache.path()).unwrap();
        let second = Profile::claim(cache.path()).unwrap();
        assert_ne!(first.directory, second.directory);
        let first_directory = first.directory.clone();
        drop(first);
        assert_eq!(Profile::claim(cache.path()).unwrap().directory, first_directory);
    }

    #[cfg(unix)]
    #[test]
    fn a_profile_is_locked_only_while_its_chrome_process_lives() {
        let profile = tempfile::tempdir().unwrap();
        let lock = profile.path().join("SingletonLock");
        assert!(!super::is_locked_by_chrome(profile.path()));
        std::os::unix::fs::symlink(format!("host-{}", std::process::id()), &lock).unwrap();
        assert!(super::is_locked_by_chrome(profile.path()));
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink("host-2147483647", &lock).unwrap();
        assert!(!super::is_locked_by_chrome(profile.path()));
    }
}
