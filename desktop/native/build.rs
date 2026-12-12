fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    #[cfg(target_os = "linux")]
    if std::env::var_os("HOST") == std::env::var_os("TARGET") {
        link_versioned_xkbcommon();
    }
}

#[cfg(target_os = "linux")]
fn link_versioned_xkbcommon() {
    use std::path::{Path, PathBuf};

    let multiarch_directory = format!("/usr/lib/{}-linux-gnu", std::env::consts::ARCH);
    for library_directory in ["/usr/lib64", &multiarch_directory, "/usr/lib"] {
        let library_directory = Path::new(library_directory);
        if library_directory.join("libxkbcommon-x11.so").exists() {
            return;
        }
        let versioned_library = library_directory.join("libxkbcommon-x11.so.0");
        if versioned_library.exists() {
            let build_output_directory = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
            let unversioned_library_link = build_output_directory.join("libxkbcommon-x11.so");
            let _ = std::fs::remove_file(&unversioned_library_link);
            std::os::unix::fs::symlink(versioned_library, unversioned_library_link).expect("symlink libxkbcommon-x11.so");
            println!("cargo::rustc-link-search=native={}", build_output_directory.display());
            return;
        }
    }
}
