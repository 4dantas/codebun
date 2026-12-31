use crate::channel::{Channel, Frame, Kind, STREAM_CHUNK, STREAM_WINDOW, invalid_channel};
use std::collections::VecDeque;
use std::io::{self, ErrorKind, Read, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const OPEN_TIMEOUT: Duration = Duration::from_secs(15);

struct Flow {
    is_opened: bool,
    has_received_end: bool,
    has_sent_end: bool,
    failure: Option<String>,
    pending: VecDeque<u8>,
    send_credit: usize,
    receive_credit: usize,
}

pub(crate) struct StreamState {
    flow: Mutex<Flow>,
    changed: Condvar,
}

impl StreamState {
    pub(crate) fn new(is_opened: bool) -> Self {
        Self {
            flow: Mutex::new(Flow {
                is_opened,
                has_received_end: false,
                has_sent_end: false,
                failure: None,
                pending: VecDeque::new(),
                send_credit: STREAM_WINDOW,
                receive_credit: STREAM_WINDOW,
            }),
            changed: Condvar::new(),
        }
    }

    pub(crate) fn receive(&self, frame: Frame) -> io::Result<()> {
        let mut flow = self.flow.lock().unwrap();
        if flow.failure.is_some() {
            return Ok(());
        }
        match frame.kind {
            Kind::Opened if !flow.is_opened && !flow.has_received_end => flow.is_opened = true,
            Kind::Data
                if flow.is_opened
                    && !flow.has_received_end
                    && frame.payload.len() <= flow.receive_credit =>
            {
                flow.receive_credit -= frame.payload.len();
                flow.pending.extend(frame.payload);
            }
            Kind::End if !frame.payload.is_empty() => {
                flow.failure =
                    Some(String::from_utf8(frame.payload).map_err(|_| invalid_channel())?);
                flow.pending.clear();
            }
            Kind::End if flow.is_opened && !flow.has_received_end => flow.has_received_end = true,
            Kind::Credit if flow.is_opened => flow.add_credit(&frame.payload)?,
            _ => return Err(invalid_channel()),
        }
        self.changed.notify_all();
        Ok(())
    }
}

impl Flow {
    fn add_credit(&mut self, payload: &[u8]) -> io::Result<()> {
        let increment =
            u32::from_be_bytes(payload.try_into().map_err(|_| invalid_channel())?) as usize;
        if increment == 0 || increment > STREAM_WINDOW - self.send_credit {
            return Err(invalid_channel());
        }
        self.send_credit += increment;
        Ok(())
    }

    fn check_failure(&self) -> io::Result<()> {
        match &self.failure {
            Some(reason) => Err(io::Error::new(ErrorKind::ConnectionRefused, reason.clone())),
            None => Ok(()),
        }
    }
}

pub(crate) struct Stream {
    channel: Channel,
    state: Arc<StreamState>,
    number: u32,
}

impl Stream {
    pub(crate) fn new(channel: Channel, state: Arc<StreamState>, number: u32) -> Self {
        Self {
            channel,
            state,
            number,
        }
    }

    pub(crate) fn wait_for_open(&self) -> io::Result<()> {
        let deadline = Instant::now() + OPEN_TIMEOUT;
        let mut flow = self.state.flow.lock().unwrap();
        loop {
            flow.check_failure()?;
            if flow.is_opened {
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(ErrorKind::TimedOut.into());
            }
            flow = self.state.changed.wait_timeout(flow, remaining).unwrap().0;
        }
    }

    pub(crate) fn finish(&self) -> io::Result<()> {
        let mut flow = self.state.flow.lock().unwrap();
        flow.check_failure()?;
        if flow.has_sent_end {
            return Ok(());
        }
        flow.has_sent_end = true;
        drop(flow);
        self.channel.send(Kind::End, self.number, Vec::new())
    }

    pub(crate) fn abort(&self, reason: &str) {
        let mut flow = self.state.flow.lock().unwrap();
        if flow.failure.is_some() {
            return;
        }
        flow.failure = Some(reason.to_owned());
        flow.pending.clear();
        self.state.changed.notify_all();
        drop(flow);
        let _ = self
            .channel
            .send(Kind::End, self.number, reason.as_bytes().to_vec());
    }
}

impl Read for &Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let mut flow = self.state.flow.lock().unwrap();
        loop {
            flow.check_failure()?;
            if !flow.pending.is_empty() {
                break;
            }
            if flow.has_received_end {
                return Ok(0);
            }
            flow = self.state.changed.wait(flow).unwrap();
        }
        let length = buffer.len().min(flow.pending.len());
        for (destination, byte) in buffer.iter_mut().zip(flow.pending.drain(..length)) {
            *destination = byte;
        }
        flow.receive_credit += length;
        drop(flow);
        self.channel.send(
            Kind::Credit,
            self.number,
            (length as u32).to_be_bytes().to_vec(),
        )?;
        Ok(length)
    }
}

impl Write for &Stream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let mut flow = self.state.flow.lock().unwrap();
        loop {
            flow.check_failure()?;
            if flow.has_sent_end {
                return Err(ErrorKind::BrokenPipe.into());
            }
            if flow.send_credit > 0 {
                break;
            }
            flow = self.state.changed.wait(flow).unwrap();
        }
        let length = buffer.len().min(flow.send_credit).min(STREAM_CHUNK);
        flow.send_credit -= length;
        drop(flow);
        self.channel
            .send(Kind::Data, self.number, buffer[..length].to_vec())?;
        Ok(length)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let flow = self.state.flow.lock().unwrap();
        self.channel.forget_stream(
            self.number,
            flow.failure.is_some() && !flow.has_received_end,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receive(state: &StreamState, kind: Kind, payload: Vec<u8>) -> io::Result<()> {
        state.receive(Frame {
            kind,
            stream: 1,
            payload,
        })
    }

    #[test]
    fn prevents_sending_past_credit_and_receiving_data_before_open_or_after_end() {
        let state = StreamState::new(false);
        assert!(receive(&state, Kind::Data, vec![1]).is_err());
        receive(&state, Kind::Opened, vec![]).unwrap();
        receive(&state, Kind::Data, vec![1; STREAM_WINDOW]).unwrap();
        assert!(receive(&state, Kind::Data, vec![1]).is_err());
        assert!(receive(&state, Kind::Credit, 1u32.to_be_bytes().to_vec()).is_err());
        receive(&state, Kind::End, vec![]).unwrap();
        assert!(receive(&state, Kind::Data, vec![1]).is_err());
    }

    #[test]
    fn preserves_the_refusal_reason_and_closes_both_directions() {
        let state = StreamState::new(false);
        receive(&state, Kind::End, b"denied".to_vec()).unwrap();
        let flow = state.flow.lock().unwrap();
        assert_eq!(flow.check_failure().unwrap_err().to_string(), "denied");
        assert!(!flow.is_opened);
    }
}
