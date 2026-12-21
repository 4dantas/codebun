use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Mutex;

use super::*;

pub(super) const PLAYER_POLICY: &str = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src https://codebun.invalid; base-uri 'none'; form-action 'none'";
pub(super) const STREAM_URL: &str = "https://codebun.invalid/stream";
const MAX_CHUNK_BYTES: u64 = 512 * 1024;

#[derive(Clone)]
pub(super) struct MediaFile {
    path: PathBuf,
    mime: &'static str,
    open_file: Arc<Mutex<Option<File>>>,
}

pub(super) struct MediaRequest {
    file: MediaFile,
    range: Option<String>,
}

impl PreviewDocument {
    pub(crate) fn player(path: PathBuf, mime: &'static str, html: SharedString) -> Self {
        let mut preview = Self::new(Path::new("player.html"), html, &Value::Null, PreviewMode::Media);
        preview.media = Some(MediaFile { path, mime, open_file: Arc::default() });
        preview
    }
}

impl MediaFile {
    pub(super) fn request(&self, params: &Value) -> MediaRequest {
        let range = params["request"]["headers"].as_object().and_then(|headers| {
            headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("range"))?.1.as_str()
        });
        MediaRequest {
            file: self.clone(),
            range: range.map(str::to_owned),
        }
    }

    fn read_chunk(&self, range: Option<&str>) -> Option<(u64, u64, Vec<u8>)> {
        let mut guard = self.open_file.lock().ok()?;
        if guard.is_none() && self.path.is_file() {
            *guard = File::open(&self.path).ok();
        }
        let file = guard.as_mut()?;
        let size = file.metadata().ok()?.len();
        let (start, length) = chunk_bounds(range, size)?;
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut bytes = vec![0; length as usize];
        file.read_exact(&mut bytes).ok()?;
        Some((start, size, bytes))
    }
}

fn chunk_bounds(range: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (from, to) = range.unwrap_or("bytes=0-").strip_prefix("bytes=")?.split_once('-')?;
    let (start, end) = if from.is_empty() {
        (size.saturating_sub(to.parse().ok()?), last)
    } else {
        (from.parse().ok()?, if to.is_empty() { last } else { last.min(to.parse().ok()?) })
    };
    let length = (end.checked_sub(start)? + 1).min(MAX_CHUNK_BYTES);
    Some((start, length))
}

impl MediaRequest {
    pub(super) fn response(&self, request: &str) -> Option<Value> {
        let (start, size, bytes) = self.file.read_chunk(self.range.as_deref())?;
        let length = bytes.len() as u64;
        let is_partial = self.range.is_some() || length < size;
        let mut headers = vec![
            json!({"name": "Content-Type", "value": self.file.mime}),
            json!({"name": "Content-Length", "value": length.to_string()}),
            json!({"name": "Accept-Ranges", "value": "bytes"}),
            json!({"name": "Cache-Control", "value": "no-store"}),
            json!({"name": "X-Content-Type-Options", "value": "nosniff"}),
        ];
        if is_partial {
            let end = start + length - 1;
            headers.push(json!({"name": "Content-Range", "value": format!("bytes {start}-{end}/{size}")}));
        }
        Some(json!({
            "requestId": request,
            "responseCode": if is_partial { 206 } else { 200 },
            "responseHeaders": headers,
            "body": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_CHUNK_BYTES, PreviewDocument, PreviewMode, chunk_bounds};
    use serde_json::json;

    #[test]
    fn serves_only_the_requested_file_bytes_with_their_absolute_position() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("voz pt-br.wav");
        std::fs::write(&path, b"0123456789").unwrap();
        let mut preview = PreviewDocument::player(path, "audio/wav", "".into());
        assert!(preview.asset("Script", "https://codebun.invalid/run.js").is_none());
        assert!(preview.asset("Stylesheet", "https://codebun.invalid/style.css").is_none());
        assert!(!PreviewMode::Interactive.policy().contains("media-src"));
        let file = preview.media.unwrap();
        let read = file.request(&json!({"request": {"headers": {"rAnGe": "bytes=3-5"}}}));
        let reply = read.response("request").unwrap();
        assert_eq!(reply["responseCode"], 206);
        assert_eq!(reply["body"], "MzQ1");
        let headers = reply["responseHeaders"].as_array().unwrap();
        assert!(headers.contains(&json!({"name": "Content-Range", "value": "bytes 3-5/10"})));
        assert!(headers.contains(&json!({"name": "Content-Type", "value": "audio/wav"})));
        assert_eq!(file.request(&json!({})).response("next").unwrap()["responseCode"], 200);
        assert!(file.request(&json!({"request":{"headers":{"Range":"bytes=20-"}}})).response("past-end").is_none());
    }

    #[test]
    fn bounds_stream_reads_and_allows_seeking_from_either_end() {
        assert_eq!(chunk_bounds(None, 12), Some((0, 12)));
        assert_eq!(chunk_bounds(Some("bytes=10-"), u64::MAX), Some((10, MAX_CHUNK_BYTES)));
        assert_eq!(chunk_bounds(Some("bytes=3-6"), 10), Some((3, 4)));
        assert_eq!(chunk_bounds(Some("bytes=7-25"), 10), Some((7, 3)));
        assert_eq!(chunk_bounds(Some("bytes=-3"), 10), Some((7, 3)));
        assert_eq!(chunk_bounds(None, 0), None);
        for range in ["bytes=10-", "bytes=-0", "bytes=3-1", "bytes=0-1,4-5", "items=0-3"] {
            assert_eq!(chunk_bounds(Some(range), 10), None);
        }
    }
}
