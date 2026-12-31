use crate::protocol::{HostTarget, Request};
use crate::stream::{Stream, StreamState};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{self, ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;

const HEADER_BYTES: usize = 9;
const MAX_PAYLOAD: usize = 8 * 1024 * 1024;
const MAX_STREAMS: usize = 128;
const MAX_RETIRED_STREAMS: usize = MAX_STREAMS * 2;
const OUTGOING_QUEUE: usize = 16;
const REQUEST_QUEUE: usize = 32;
pub(crate) const STREAM_WINDOW: usize = 256 * 1024;
pub(crate) const STREAM_CHUNK: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u8)]
pub(crate) enum Kind {
    Control,
    Open,
    Opened,
    Data,
    End,
    Credit,
}

pub(crate) struct Frame {
    pub(crate) kind: Kind,
    pub(crate) stream: u32,
    pub(crate) payload: Vec<u8>,
}

pub(crate) fn invalid_channel() -> io::Error {
    ErrorKind::InvalidData.into()
}

impl Frame {
    fn read_from(mut reader: impl Read) -> io::Result<Option<Self>> {
        let mut header = [0; HEADER_BYTES];
        if reader.read(&mut header[..1])? == 0 {
            return Ok(None);
        }
        reader.read_exact(&mut header[1..])?;
        let kind = match header[0] {
            0 => Kind::Control,
            1 => Kind::Open,
            2 => Kind::Opened,
            3 => Kind::Data,
            4 => Kind::End,
            5 => Kind::Credit,
            _ => return Err(invalid_channel()),
        };
        let stream = u32::from_be_bytes(header[1..5].try_into().unwrap());
        let length = u32::from_be_bytes(header[5..9].try_into().unwrap()) as usize;
        if !Self::has_valid_header(kind, stream, length) {
            return Err(invalid_channel());
        }
        let mut payload = vec![0; length];
        reader.read_exact(&mut payload)?;
        Ok(Some(Self {
            kind,
            stream,
            payload,
        }))
    }

    fn has_valid_header(kind: Kind, stream: u32, length: usize) -> bool {
        length <= MAX_PAYLOAD
            && match kind {
                Kind::Control => stream == 0 && length > 0,
                Kind::Open => stream != 0 && stream.is_multiple_of(2) && length > 0,
                Kind::Opened => stream % 2 == 1 && length == 0,
                Kind::Data => stream != 0 && length > 0 && length <= STREAM_WINDOW,
                Kind::End => stream != 0,
                Kind::Credit => stream != 0 && length == 4,
            }
    }

    fn write_to(&self, mut writer: impl Write) -> io::Result<()> {
        let mut header = [0; HEADER_BYTES];
        header[0] = self.kind as u8;
        header[1..5].copy_from_slice(&self.stream.to_be_bytes());
        header[5..9].copy_from_slice(&(self.payload.len() as u32).to_be_bytes());
        writer.write_all(&header)?;
        writer.write_all(&self.payload)?;
        writer.flush()
    }
}

struct Outgoing {
    frame: Frame,
    is_watch: bool,
    receipt: Option<mpsc::Sender<()>>,
}

struct ChannelState {
    outgoing: SyncSender<Outgoing>,
    streams: Mutex<HashMap<u32, Arc<StreamState>>>,
    retired_streams: Mutex<VecDeque<u32>>,
    next_guest_stream: AtomicU32,
    has_pending_watch: Arc<AtomicBool>,
}

#[derive(Clone)]
pub(crate) struct Channel(Arc<ChannelState>);

impl Channel {
    pub(crate) fn start() -> (Self, Receiver<Request>) {
        let (outgoing, frames) = mpsc::sync_channel(OUTGOING_QUEUE);
        let (requests, receiver) = mpsc::sync_channel(REQUEST_QUEUE);
        let has_pending_watch = Arc::new(AtomicBool::new(false));
        let channel = Self(Arc::new(ChannelState {
            outgoing,
            streams: Mutex::default(),
            retired_streams: Mutex::default(),
            next_guest_stream: AtomicU32::new(1),
            has_pending_watch: has_pending_watch.clone(),
        }));
        thread::spawn(move || write_frames(frames, has_pending_watch));
        let reader = channel.clone();
        thread::spawn(move || match reader.read_frames(requests) {
            Ok(()) => std::process::exit(0),
            Err(_) => exit_channel("Invalid or interrupted host channel"),
        });
        (channel, receiver)
    }

    fn read_frames(&self, requests: SyncSender<Request>) -> io::Result<()> {
        let mut incoming = io::stdin().lock();
        while let Some(frame) = Frame::read_from(&mut incoming)? {
            match frame.kind {
                Kind::Control => {
                    let request: Request =
                        serde_json::from_slice(&frame.payload).map_err(|_| invalid_channel())?;
                    if let Err(mpsc::TrySendError::Full(request)) = requests.try_send(request) {
                        self.send_control(
                            json!({"id": request.id, "error": "unavailable"}),
                            false,
                        )?;
                    }
                }
                Kind::Open => self.accept_stream(frame)?,
                _ => self.receive_stream_frame(frame)?,
            }
        }
        Ok(())
    }

    fn accept_stream(&self, frame: Frame) -> io::Result<()> {
        let target =
            serde_json::from_slice::<HostTarget>(&frame.payload).map_err(|_| invalid_channel())?;
        let stream = match self.register_stream(frame.stream, true) {
            Ok(stream) => stream,
            Err(error) if error.kind() == ErrorKind::ResourceBusy => {
                return self.send(Kind::End, frame.stream, b"Too many streams".to_vec());
            }
            Err(error) => return Err(error),
        };
        self.send(Kind::Opened, frame.stream, Vec::new())?;
        thread::spawn(move || crate::files::transfer(stream, target));
        Ok(())
    }

    fn receive_stream_frame(&self, frame: Frame) -> io::Result<()> {
        if frame.kind == Kind::End {
            std::str::from_utf8(&frame.payload).map_err(|_| invalid_channel())?;
        }
        let state = self.0.streams.lock().unwrap().get(&frame.stream).cloned();
        match state {
            Some(state) => state.receive(frame),
            None if matches!(frame.kind, Kind::End | Kind::Credit) => Ok(()),
            None if self
                .0
                .retired_streams
                .lock()
                .unwrap()
                .contains(&frame.stream) =>
            {
                Ok(())
            }
            None => Err(invalid_channel()),
        }
    }

    pub(crate) fn open_tcp(&self, host: &str, port: u16) -> io::Result<Stream> {
        let stream_number = self
            .0
            .next_guest_stream
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |stream_number| {
                stream_number.checked_add(2)
            })
            .map_err(|_| ErrorKind::ResourceBusy)?;
        let stream = self.register_stream(stream_number, false)?;
        let target = json!({"target": "tcp", "host": host, "port": port});
        self.send(Kind::Open, stream_number, serde_json::to_vec(&target)?)?;
        Ok(stream)
    }

    fn register_stream(&self, number: u32, is_opened: bool) -> io::Result<Stream> {
        let mut streams = self.0.streams.lock().unwrap();
        if streams.contains_key(&number) {
            return Err(invalid_channel());
        }
        if streams.len() == MAX_STREAMS {
            return Err(ErrorKind::ResourceBusy.into());
        }
        let state = Arc::new(StreamState::new(is_opened));
        streams.insert(number, state.clone());
        Ok(Stream::new(self.clone(), state, number))
    }

    pub(crate) fn forget_stream(&self, number: u32, may_have_in_flight_data: bool) {
        let mut streams = self.0.streams.lock().unwrap();
        if may_have_in_flight_data {
            let mut retired = self.0.retired_streams.lock().unwrap();
            retired.push_back(number);
            if retired.len() > MAX_RETIRED_STREAMS {
                retired.pop_front();
            }
        }
        streams.remove(&number);
    }

    pub(crate) fn send(&self, kind: Kind, stream: u32, payload: Vec<u8>) -> io::Result<()> {
        self.enqueue(Outgoing {
            frame: Frame {
                kind,
                stream,
                payload,
            },
            is_watch: false,
            receipt: None,
        })
    }

    fn enqueue(&self, outgoing: Outgoing) -> io::Result<()> {
        self.0
            .outgoing
            .send(outgoing)
            .map_err(|_| ErrorKind::BrokenPipe.into())
    }

    pub(crate) fn send_control(&self, message: Value, waits_for_write: bool) -> io::Result<()> {
        let (receipt, confirmed) = mpsc::channel();
        let frame = control_frame(message)?;
        self.enqueue(Outgoing {
            frame,
            is_watch: false,
            receipt: waits_for_write.then_some(receipt),
        })?;
        if waits_for_write {
            confirmed.recv().map_err(|_| ErrorKind::BrokenPipe)?;
        }
        Ok(())
    }

    pub(crate) fn can_watch(&self) -> bool {
        !self.0.has_pending_watch.load(Ordering::Acquire)
    }

    pub(crate) fn send_watch(&self, message: Value) -> io::Result<bool> {
        let frame = control_frame(message)?;
        self.0.has_pending_watch.store(true, Ordering::Release);
        if self
            .0
            .outgoing
            .try_send(Outgoing {
                frame,
                is_watch: true,
                receipt: None,
            })
            .is_err()
        {
            self.0.has_pending_watch.store(false, Ordering::Release);
            return Ok(false);
        }
        Ok(true)
    }
}

fn control_frame(message: Value) -> io::Result<Frame> {
    let payload = serde_json::to_vec(&message)?;
    if payload.len() > MAX_PAYLOAD {
        return Err(invalid_channel());
    }
    Ok(Frame {
        kind: Kind::Control,
        stream: 0,
        payload,
    })
}

fn write_frames(frames: Receiver<Outgoing>, has_pending_watch: Arc<AtomicBool>) {
    let mut stdout = io::stdout().lock();
    for outgoing in frames {
        if outgoing.frame.write_to(&mut stdout).is_err() {
            exit_channel("Cannot write guest channel");
        }
        if outgoing.is_watch {
            has_pending_watch.store(false, Ordering::Release);
        }
        if let Some(receipt) = outgoing.receipt {
            let _ = receipt.send(());
        }
    }
}

fn exit_channel(diagnostic: &str) -> ! {
    eprintln!("{diagnostic}");
    std::process::exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_big_endian_frames_and_detects_clean_eof() {
        let host_frame = Frame {
            kind: Kind::Data,
            stream: 258,
            payload: vec![78; 257],
        };
        let mut bytes = Vec::new();
        host_frame.write_to(&mut bytes).unwrap();
        assert_eq!(bytes[..9], [3, 0, 0, 1, 2, 0, 0, 1, 1]);
        let mut reader = bytes.as_slice();
        let frame = Frame::read_from(&mut reader).unwrap().unwrap();
        assert_eq!(frame.payload, host_frame.payload);
        assert!(Frame::read_from(reader).unwrap().is_none());
    }

    #[test]
    fn rejects_invalid_kind_stream_length_and_truncation() {
        for header in [
            [6, 0, 0, 0, 0, 0, 0, 0, 0],
            [1, 0, 0, 0, 1, 0, 0, 0, 2],
            [2, 0, 0, 0, 2, 0, 0, 0, 0],
            [0, 0, 0, 0, 0, 0, 128, 0, 1],
            [5, 0, 0, 0, 2, 0, 0, 0, 3],
            [4, 0, 0, 0, 2, 0, 0, 0, 1],
        ] {
            assert!(Frame::read_from(header.as_slice()).is_err());
        }
        assert!(Frame::read_from([1].as_slice()).is_err());
    }
}
