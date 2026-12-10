use std::path::PathBuf;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    for library_directory in ["/usr/lib64", "/usr/lib/x86_64-linux-gnu", "/usr/lib"] {
        let library_directory = PathBuf::from(library_directory);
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
