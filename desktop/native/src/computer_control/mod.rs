mod protocol;

#[cfg(target_os = "linux")]
mod activity;
#[cfg(target_os = "linux")]
mod capture;
#[cfg(target_os = "linux")]
mod desktop_session;
#[cfg(target_os = "linux")]
mod frame;
#[cfg(target_os = "linux")]
mod geometry;
#[cfg(target_os = "linux")]
mod input;
#[cfg(target_os = "linux")]
mod keys;
#[cfg(target_os = "linux")]
mod layout;
#[cfg(target_os = "linux")]
mod monitors;
#[cfg(target_os = "linux")]
mod overlays;
#[cfg(target_os = "linux")]
mod panel_window;
#[cfg(target_os = "linux")]
mod service;

#[cfg(target_os = "linux")]
pub use service::serve_requests;

#[cfg(not(target_os = "linux"))]
pub fn serve_requests() {
    use std::io::{self, BufRead};

    for line in io::stdin().lock().lines().map_while(Result::ok) {
        if let Some(request) = protocol::read_request(&line) {
            let reply = request
                .response_id
                .reply(Err(protocol::ErrorCode::Unavailable.into()));
            if protocol::write_message(io::stdout().lock(), &reply).is_err() {
                break;
            }
        }
    }
}
