use crate::channel::Channel;
use crate::stream::Stream;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

const SOCKS_ADDRESS: &str = "127.0.0.1:1080";
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONNECTIONS: usize = 128;
const SOCKS_VERSION: u8 = 5;
const CONNECT: u8 = 1;
const NO_AUTHENTICATION: u8 = 0;
const NO_ACCEPTABLE_METHOD: u8 = 255;

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq)]
enum Status {
    Succeeded = 0,
    Failure = 1,
    RulesetDenied = 2,
    NetworkUnreachable = 3,
    HostUnreachable = 4,
    ConnectionRefused = 5,
    TtlExpired = 6,
    CommandUnsupported = 7,
    AddressUnsupported = 8,
}

struct Destination {
    host: String,
    port: u16,
}

pub(crate) fn start_server(channel: Channel) -> io::Result<()> {
    let listener = TcpListener::bind(SOCKS_ADDRESS)?;
    let connections = Arc::new(AtomicUsize::new(0));
    thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            if connections.fetch_add(1, Ordering::AcqRel) >= MAX_CONNECTIONS {
                connections.fetch_sub(1, Ordering::AcqRel);
                continue;
            }
            let connection_channel = channel.clone();
            let connections = connections.clone();
            thread::spawn(move || {
                let _ = serve_connection(socket, connection_channel);
                connections.fetch_sub(1, Ordering::AcqRel);
            });
        }
    });
    Ok(())
}

fn serve_connection(mut socket: TcpStream, channel: Channel) -> io::Result<()> {
    socket.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    socket.set_write_timeout(Some(HANDSHAKE_TIMEOUT))?;
    negotiate_authentication(&mut socket)?;
    let destination = match read_destination(&mut socket) {
        Ok(destination) => destination,
        Err(status) => return write_reply(socket, status),
    };
    let stream = match channel.open_tcp(&destination.host, destination.port) {
        Ok(stream) => stream,
        Err(_) => return write_reply(socket, Status::Failure),
    };
    if let Err(error) = stream.wait_for_open() {
        stream.abort("SOCKS connection could not open");
        return write_reply(socket, refusal_status(&error));
    }
    if let Err(error) =
        write_reply(&mut socket, Status::Succeeded).and_then(|()| socket.set_nonblocking(true))
    {
        stream.abort("SOCKS client disconnected");
        return Err(error);
    }
    relay_socket(socket, stream)
}

fn negotiate_authentication(socket: &mut (impl Read + Write)) -> io::Result<()> {
    let [version, method_count] = read_bytes(socket)?;
    if version != SOCKS_VERSION || method_count == 0 {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut methods = vec![0; method_count as usize];
    socket.read_exact(&mut methods)?;
    if !methods.contains(&NO_AUTHENTICATION) {
        socket.write_all(&[SOCKS_VERSION, NO_ACCEPTABLE_METHOD])?;
        return Err(ErrorKind::PermissionDenied.into());
    }
    socket.write_all(&[SOCKS_VERSION, NO_AUTHENTICATION])
}

fn read_destination(mut reader: impl Read) -> Result<Destination, Status> {
    let [version, command, reserved, address_type] =
        read_bytes(&mut reader).map_err(|_| Status::Failure)?;
    if version != SOCKS_VERSION || reserved != 0 {
        return Err(Status::Failure);
    }
    if command != CONNECT {
        return Err(Status::CommandUnsupported);
    }
    let host = match address_type {
        1 => Ipv4Addr::from(read_bytes::<4>(&mut reader).map_err(|_| Status::Failure)?).to_string(),
        3 => read_domain(&mut reader)?,
        4 => {
            Ipv6Addr::from(read_bytes::<16>(&mut reader).map_err(|_| Status::Failure)?).to_string()
        }
        _ => return Err(Status::AddressUnsupported),
    };
    let port = u16::from_be_bytes(read_bytes(&mut reader).map_err(|_| Status::Failure)?);
    if port == 0 {
        return Err(Status::Failure);
    }
    Ok(Destination { host, port })
}

fn read_domain(reader: &mut impl Read) -> Result<String, Status> {
    let [length] = read_bytes(reader).map_err(|_| Status::Failure)?;
    let mut domain = vec![0; length as usize];
    reader
        .read_exact(&mut domain)
        .map_err(|_| Status::Failure)?;
    if domain.is_empty()
        || !domain
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(byte))
    {
        return Err(Status::AddressUnsupported);
    }
    String::from_utf8(domain).map_err(|_| Status::AddressUnsupported)
}

fn read_bytes<const LENGTH: usize>(reader: &mut impl Read) -> io::Result<[u8; LENGTH]> {
    let mut bytes = [0; LENGTH];
    reader.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn refusal_status(error: &io::Error) -> Status {
    let reason = error.to_string().to_ascii_lowercase();
    if reason.contains("denied") || reason.contains("blocked") || reason.contains("not allowed") {
        Status::RulesetDenied
    } else if reason.contains("enetunreach") || reason.contains("network unreachable") {
        Status::NetworkUnreachable
    } else if reason.contains("ehostunreach")
        || reason.contains("enotfound")
        || reason.contains("host unreachable")
    {
        Status::HostUnreachable
    } else if error.kind() == ErrorKind::TimedOut
        || reason.contains("timed out")
        || reason.contains("etimedout")
    {
        Status::TtlExpired
    } else {
        Status::ConnectionRefused
    }
}

fn write_reply(mut writer: impl Write, status: Status) -> io::Result<()> {
    writer.write_all(&[SOCKS_VERSION, status as u8, 0, 1, 0, 0, 0, 0, 0, 0])
}

fn relay_socket(socket: TcpStream, stream: Stream) -> io::Result<()> {
    let upload_socket = socket.try_clone()?;
    let stream = Arc::new(stream);
    let upload_stream = stream.clone();
    thread::spawn(
        move || match io::copy(&mut RelaySocket(&upload_socket), &mut &*upload_stream) {
            Ok(_) => {
                let _ = upload_stream.finish();
            }
            Err(_) => {
                upload_stream.abort("SOCKS upload failed");
                let _ = upload_socket.shutdown(Shutdown::Both);
            }
        },
    );
    match io::copy(&mut &*stream, &mut RelaySocket(&socket)) {
        Ok(_) => socket.shutdown(Shutdown::Write),
        Err(error) => {
            stream.abort("SOCKS download failed");
            let _ = socket.shutdown(Shutdown::Both);
            Err(error)
        }
    }
}

struct RelaySocket<'socket>(&'socket TcpStream);

impl RelaySocket<'_> {
    fn wait_for_ready(
        &self,
        events: libc::c_short,
        mut operation: impl FnMut() -> io::Result<usize>,
    ) -> io::Result<usize> {
        let mut descriptor = libc::pollfd {
            fd: self.0.as_raw_fd(),
            events,
            revents: 0,
        };
        loop {
            match operation() {
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    let polled = unsafe { libc::poll(&mut descriptor, 1, -1) };
                    if polled == -1 && io::Error::last_os_error().kind() != ErrorKind::Interrupted {
                        return Err(io::Error::last_os_error());
                    }
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                answer => return answer,
            }
        }
    }
}

impl Read for RelaySocket<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.wait_for_ready(libc::POLLIN, || (&*self.0).read(bytes))
    }
}

impl Write for RelaySocket<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.wait_for_ready(libc::POLLOUT, || (&*self.0).write(bytes))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_connect_address_types_and_ports() {
        for (bytes, expected) in [
            (&[5, 1, 0, 1, 127, 0, 0, 1, 1, 187][..], "127.0.0.1"),
            (&[5, 1, 0, 3, 3, b'd', b'e', b'v', 1, 187][..], "dev"),
            (
                &[
                    5, 1, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 187,
                ][..],
                "::1",
            ),
        ] {
            let destination = read_destination(bytes).unwrap();
            assert_eq!(destination.host, expected);
            assert_eq!(destination.port, 443);
        }
    }

    #[test]
    fn declines_unsupported_commands_and_authentication() {
        assert!(matches!(
            read_destination(&[5, 2, 0, 1][..]),
            Err(Status::CommandUnsupported)
        ));
        assert!(matches!(
            read_destination(&[5, 1, 0, 9][..]),
            Err(Status::AddressUnsupported)
        ));
        let mut handshake = io::Cursor::new(vec![5, 1, 2]);
        assert!(negotiate_authentication(&mut handshake).is_err());
        assert_eq!(&handshake.into_inner()[3..], &[5, 255]);
    }

    #[test]
    fn maps_refusals_to_socks_status_codes() {
        let refusal = io::Error::new(ErrorKind::ConnectionRefused, "Destination denied");
        let mut bytes = Vec::new();
        write_reply(&mut bytes, refusal_status(&refusal)).unwrap();
        assert_eq!(bytes, [5, 2, 0, 1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(
            refusal_status(&ErrorKind::TimedOut.into()),
            Status::TtlExpired
        );
    }
}
