use super::XResult;
use crate::process::{
    AGENT_UID, AGENT_XAUTHORITY, BROWSER_UID, BROWSER_XAUTHORITY, DISPLAY, ROOT_XAUTHORITY,
};
use std::fs::{File, OpenOptions};
use std::io::{IoSlice, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use x11rb::connection::RequestConnection;
use x11rb::errors::ParseError;
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::x11_utils::TryParse;

pub(super) const AUTH_PROTOCOL: &[u8] = b"MIT-MAGIC-COOKIE-1";
const COOKIE_BYTES: usize = 16;
const AUTHORIZATION_REPLY_BYTES: usize = 32;
const AUTHORIZATION_LENGTH_OFFSET: usize = 12;
const GENERATE_AUTHORIZATION: u8 = 1;
const AUTHORIZATION_TIMEOUT_MASK: u32 = 1;
const AUTHORIZATION_TRUST_MASK: u32 = 2;
const UNTRUSTED_CLIENT: u32 = 1;
const NO_EXPIRY: u32 = 0;

pub(super) fn write_desktop_authorizations() -> std::io::Result<[u8; COOKIE_BYTES]> {
    let mut cookie = [0; COOKIE_BYTES];
    File::open("/dev/urandom")?.read_exact(&mut cookie)?;
    write_authorization(ROOT_XAUTHORITY, &cookie)?;
    write_authorization(BROWSER_XAUTHORITY, &cookie)?;
    std::os::unix::fs::chown(BROWSER_XAUTHORITY, Some(BROWSER_UID), Some(BROWSER_UID))?;
    Ok(cookie)
}

pub(super) fn write_agent_authorization(connection: &RustConnection) -> XResult<()> {
    let extension = connection.query_extension(b"SECURITY")?.reply()?;
    if !extension.present {
        return Err("Xvfb did not expose the SECURITY extension".into());
    }
    let request = authorization_request(extension.major_opcode);
    let authorization = connection
        .send_request_with_reply::<Authorization>(&[IoSlice::new(&request)], Vec::new())?
        .reply()?;
    write_authorization(AGENT_XAUTHORITY, &authorization.cookie)?;
    std::os::unix::fs::chown(AGENT_XAUTHORITY, Some(AGENT_UID), Some(AGENT_UID))?;
    Ok(())
}

fn authorization_request(extension_opcode: u8) -> Vec<u8> {
    let mut request = vec![extension_opcode, GENERATE_AUTHORIZATION, 0, 0];
    request.extend_from_slice(&(AUTH_PROTOCOL.len() as u16).to_ne_bytes());
    request.extend_from_slice(&0u16.to_ne_bytes());
    request
        .extend_from_slice(&(AUTHORIZATION_TIMEOUT_MASK | AUTHORIZATION_TRUST_MASK).to_ne_bytes());
    request.extend_from_slice(AUTH_PROTOCOL);
    request.resize(request.len().next_multiple_of(4), 0);
    request.extend_from_slice(&NO_EXPIRY.to_ne_bytes());
    request.extend_from_slice(&UNTRUSTED_CLIENT.to_ne_bytes());
    let units = (request.len() / 4) as u16;
    request[2..4].copy_from_slice(&units.to_ne_bytes());
    request
}

struct Authorization {
    cookie: [u8; COOKIE_BYTES],
}

impl TryParse for Authorization {
    fn try_parse(bytes: &[u8]) -> Result<(Self, &[u8]), ParseError> {
        let length = bytes
            .get(AUTHORIZATION_LENGTH_OFFSET..)
            .and_then(|bytes| u16::try_parse(bytes).ok())
            .ok_or(ParseError::InsufficientData)?
            .0;
        if usize::from(length) != COOKIE_BYTES {
            return Err(ParseError::InvalidValue);
        }
        let cookie_end = AUTHORIZATION_REPLY_BYTES + COOKIE_BYTES;
        let cookie = bytes
            .get(AUTHORIZATION_REPLY_BYTES..cookie_end)
            .ok_or(ParseError::InsufficientData)?
            .try_into()
            .unwrap();
        Ok((Self { cookie }, &bytes[cookie_end..]))
    }
}

fn write_authorization(path: &str, cookie: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(path)?;
    file.write_all(&u16::MAX.to_be_bytes())?;
    for field in [
        b"".as_slice(),
        DISPLAY[1..].as_bytes(),
        AUTH_PROTOCOL,
        cookie,
    ] {
        file.write_all(&(field.len() as u16).to_be_bytes())?;
        file.write_all(field)?;
    }
    Ok(())
}
