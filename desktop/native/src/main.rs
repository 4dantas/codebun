#![cfg_attr(windows, windows_subsystem = "windows")]

mod app;
mod bench;
mod conversation;
mod design;
mod host;
mod root;
mod screens;
mod shell;

fn main() {
    if std::env::args_os().nth(1).is_some_and(|argument| argument == "--version") {
        println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
        return;
    }
    app::run();
}
