use super::frame::Frame;
use super::geometry::Size;
use super::desktop_session::{Stream, unavailable};
use super::protocol::{ErrorCode, Failure};
use async_io::Timer;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures::future::{Either, select};
use image::{ExtendedColorType, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};
use std::io;
use std::process::Output;
use std::time::Duration;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(3);
const CAPTURE_ATTEMPTS: usize = 2;
const JPEG_QUALITY: u8 = 85;
const GST_LAUNCH: &str = "gst-launch-1.0";
const RGB_CHANNELS: usize = 3;
const RGB_ROW_ALIGNMENT: usize = 4;

pub(super) async fn capture_frame(stream: &Stream) -> Result<Frame, Failure> {
    for _ in 0..CAPTURE_ATTEMPTS {
        if let Either::Left((frame, _)) =
            select(Box::pin(grab_rgb(stream)), Timer::after(CAPTURE_TIMEOUT)).await
        {
            return frame;
        }
    }
    Err(unavailable("Screen capture timed out"))
}

async fn grab_rgb(stream: &Stream) -> Result<Frame, Failure> {
    let size = stream.geometry.image;
    let mut pipeline = build_pipeline(stream.node, size);
    let output = pipeline
        .output()
        .await
        .map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => unavailable(format!("{GST_LAUNCH} is missing")),
            _ => Failure::with_detail(ErrorCode::Failed, error),
        })?;
    if !output.status.success() {
        return Err(pipeline_failure(&output));
    }
    unpack_rgb(&output.stdout, size)
}

fn build_pipeline(node: u32, size: Size) -> async_process::Command {
    let mut pipeline = async_process::Command::new(GST_LAUNCH);
    pipeline.env("LC_ALL", "C").args([
        "-q",
        "pipewiresrc",
        &format!("path={node}"),
        "num-buffers=1",
        "!",
        "videoconvert",
        "!",
        "videoscale",
        "!",
        &format!(
            "video/x-raw,format=RGB,width={},height={}",
            size.width, size.height
        ),
        "!",
        "fdsink",
        "fd=1",
    ]);
    pipeline.kill_on_drop(true);
    pipeline
}

fn pipeline_failure(output: &Output) -> Failure {
    let diagnostic = String::from_utf8_lossy(&output.stderr);
    let detail = diagnostic.trim();
    let detail = if detail.is_empty() {
        output.status.to_string()
    } else {
        detail.to_owned()
    };
    unavailable(format!("{GST_LAUNCH}: {detail}"))
}

fn unpack_rgb(raw: &[u8], size: Size) -> Result<Frame, Failure> {
    let row_bytes = size.width as usize * RGB_CHANNELS;
    let stride = row_bytes.next_multiple_of(RGB_ROW_ALIGNMENT);
    if raw.len() != stride * size.height as usize {
        return Err(unavailable("Unexpected RGB frame size from GStreamer"));
    }
    let mut pixels = Vec::with_capacity(row_bytes * size.height as usize);
    for row in raw.chunks_exact(stride) {
        pixels.extend_from_slice(&row[..row_bytes]);
    }
    Ok(Frame { size, pixels })
}

pub(super) fn encode_screenshot(frame: &Frame) -> Result<Value, Failure> {
    let mut jpeg = Vec::new();
    let Size { width, height } = frame.size;
    JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode(&frame.pixels, width, height, ExtendedColorType::Rgb8)
        .map_err(|error| Failure::with_detail(ErrorCode::Failed, error))?;
    Ok(json!({ "jpeg": STANDARD.encode(jpeg), "width": width, "height": height }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_padding_from_each_rgb_row() {
        let raw = [1, 2, 3, 0, 4, 5, 6, 0];
        let size = Size {
            width: 1,
            height: 2,
        };
        assert_eq!(unpack_rgb(&raw, size).unwrap().pixels, [1, 2, 3, 4, 5, 6]);
        assert!(unpack_rgb(&raw[..6], size).is_err());
    }
}
