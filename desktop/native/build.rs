fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        embed_windows_resources();
    }
    #[cfg(target_os = "linux")]
    if std::env::var_os("HOST") == std::env::var_os("TARGET") {
        link_versioned_xkbcommon();
    }
}

fn embed_windows_resources() {
    println!("cargo::rerun-if-changed=windows/codebun.rc");
    println!("cargo::rerun-if-changed=../../assets/brand/codebun.ico");
    let version = [
        format!("MAJOR_VERSION={}", env!("CARGO_PKG_VERSION_MAJOR")),
        format!("MINOR_VERSION={}", env!("CARGO_PKG_VERSION_MINOR")),
        format!("PATCH_VERSION={}", env!("CARGO_PKG_VERSION_PATCH")),
    ];
    embed_resource::compile("windows/codebun.rc", &version)
        .manifest_required()
        .expect("could not embed CodeBun Windows resources");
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
