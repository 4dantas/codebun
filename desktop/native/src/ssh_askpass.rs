use std::env;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(5);

pub fn answer_prompt() -> Option<bool> {
    let ticket = env::var("CODEBUN_SSH_ASKPASS").ok()?;
    Some(send_password(&ticket).is_ok())
}

fn send_password(ticket: &str) -> io::Result<()> {
    let (port, token) = ticket.split_once('/').ok_or(io::ErrorKind::InvalidInput)?;
    let port = port.parse::<u16>().map_err(|_| io::ErrorKind::InvalidInput)?;
    let mut stream = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), TIMEOUT)?;
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    stream.write_all(token.as_bytes())?;
    let mut password = Vec::new();
    stream.read_to_end(&mut password)?;
    if password.is_empty() {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    io::stdout().write_all(&password)
}
