use gpui_kit::*;
use serde_json::{Value, json};

use crate::host::model::Model;
use crate::screens::files::{DocumentRef, open_document};

const SCHEMES: [&str; 3] = ["https://", "http://", "file://"];
const STOP: &[char] = &['"', '\'', '<', '>', '`'];
const BRACKETS: [(char, char); 3] = [('(', ')'), ('[', ']'), ('{', '}')];
const TRAILING: &[char] = &['.', ',', ';', ':', '!', '?', ')', ']', '}'];

pub fn find_links(text: &str) -> Vec<(std::ops::Range<usize>, String)> {
    let chars: Vec<char> = text.chars().collect();
    let lower: String = text.to_ascii_lowercase();
    let lower: Vec<char> = lower.chars().collect();
    let mut found = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        let Some(scheme) = SCHEMES.iter().find(|s| s.chars().enumerate().all(|(i, c)| lower.get(at + i) == Some(&c))) else {
            at += 1;
            continue;
        };
        let start = at;
        let mut end = start + scheme.len();
        while end < chars.len() && !chars[end].is_whitespace() && !STOP.contains(&chars[end]) {
            end += 1;
        }
        end = trim_trailing(&chars, start, start + scheme.len(), end);
        if end > start + scheme.len() {
            found.push((start..end, chars[start..end].iter().filter(|c| **c != '\0').collect()));
            at = end;
        } else {
            at += 1;
        }
    }
    append_file_paths(&chars, &mut found);
    found
}

fn trim_trailing(chars: &[char], start: usize, floor: usize, mut end: usize) -> usize {
    let mut balances = None;
    while end > floor && TRAILING.contains(&chars[end - 1]) {
        if let Some(pair) = BRACKETS.iter().position(|(_, closing)| *closing == chars[end - 1]) {
            let unmatched_openings = balances.get_or_insert_with(|| bracket_balances(&chars[start..end]));
            if unmatched_openings[pair] >= 0 {
                break;
            }
            unmatched_openings[pair] += 1;
        }
        end -= 1;
    }
    end
}

fn bracket_balances(text: &[char]) -> [isize; BRACKETS.len()] {
    let mut balances = [0; BRACKETS.len()];
    for character in text {
        for (balance, (opening, closing)) in balances.iter_mut().zip(BRACKETS) {
            *balance += isize::from(*character == opening) - isize::from(*character == closing);
        }
    }
    balances
}

fn append_file_paths(chars: &[char], found: &mut Vec<(std::ops::Range<usize>, String)>) {
    let breaks = |c: char| c.is_whitespace() || STOP.contains(&c);
    let mut at = 0;
    while at < chars.len() {
        let mut start = at;
        let mut end = at;
        while end < chars.len() && !breaks(chars[end]) {
            end += 1;
        }
        at = end + 1;
        while start < end && matches!(chars[start], '(' | '[' | '{') {
            start += 1;
        }
        end = trim_trailing(chars, start, start, end);
        let word: String = chars[start..end].iter().filter(|c| **c != '\0').collect();
        if word.contains("://") || found.iter().any(|(r, _)| r.start < end && start < r.end) {
            continue;
        }
        let Some((path, Some(_))) = parse_file_link(&word) else { continue };
        let name = path.rsplit('/').next().unwrap_or_default();
        let extension = name.rsplit_once('.').is_some_and(|(_, e)| e.chars().any(char::is_alphabetic));
        if path.contains('/') || extension {
            found.push((start..end, word));
        }
    }
    found.sort_by_key(|(range, _)| range.start);
}

fn number(text: &str) -> Option<u32> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
}

pub fn parse_file_link(href: &str) -> Option<(String, Option<u32>)> {
    if href.is_empty() || href.len() > 8192 || href.chars().any(char::is_control) {
        return None;
    }
    let mut value = href;
    if href.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
        let rest = href[5..].strip_prefix("//")?;
        value = rest.strip_prefix("localhost").unwrap_or(rest);
        if !value.starts_with('/') {
            return None;
        }
    }
    let mut line = None;
    if let Some((path, anchor)) = value.rsplit_once("#L").or_else(|| value.rsplit_once("#l")) {
        let digits = anchor.split(['C', 'c', '-']).next().unwrap_or_default();
        line = Some(number(digits)?);
        value = path;
    } else {
        let parts: Vec<&str> = value.split(':').collect();
        let numeric = |part: &str| number(part.split('-').next().unwrap_or_default());
        let mut keep = parts.len();
        while keep > 1 && parts.len() - keep < 3 && numeric(parts[keep - 1]).is_some() {
            keep -= 1;
        }
        if keep < parts.len() {
            line = numeric(parts[keep]);
            value = &value[..parts[..keep].iter().map(|p| p.len() + 1).sum::<usize>() - 1];
        }
    }
    if line == Some(0) || value.contains(['?', '#']) {
        return None;
    }
    let path = percent_decode(value)?;
    let bad = path.is_empty()
        || path.trim() != path
        || path.contains(['<', '>', '"', '|', '*', ':'])
        || path.starts_with("//")
        || path.starts_with('~')
        || matches!(path.trim_end_matches('/'), "" | "." | "..")
        || (!path.contains('/') && !path.rsplit_once('.').is_some_and(|(_, e)| !e.is_empty() && !e.contains(' ')));
    (!bad).then_some((path, line))
}

fn percent_decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let hex = [rest.next()?, rest.next()?];
        bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(bytes).ok().filter(|text| !text.chars().any(char::is_control))
}

pub fn resolve_under(path: &str, base: Option<&str>) -> Option<String> {
    if path.starts_with('/') {
        return Some(path.to_owned());
    }
    let base = base.filter(|base| base.starts_with('/'))?;
    Some(format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches("./")))
}

pub fn open_file(link: &str, directory: Option<String>, model: &Entity<Model>, cx: &mut App) {
    let Some((path, line)) = parse_file_link(link) else { return };
    let answer = model.read(cx).call("fileResolve", json!({ "path": path, "directory": directory }), cx);
    let model = model.clone();
    cx.spawn(async move |cx| {
        let Ok(target) = answer.await else { return };
        let Some(path) = target["path"].as_str().map(str::to_owned) else { return };
        let reveal = target["directory"] == Value::Bool(true);
        cx.update(|cx| open_document(DocumentRef { path, line, reveal }, &model, cx));
    })
    .detach();
}

pub fn is_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

#[cfg(test)]
mod tests {
    use super::{is_web_url, find_links, parse_file_link, resolve_under};
    use core::prelude::rust_2024::test;

    #[test]
    fn finds_urls_without_trailing_punctuation() {
        let text = "see https://a.dev/x?y=1. and (http://b.io) or file:///tmp/a.rs:3 'https://c'";
        let links: Vec<_> = find_links(text).into_iter().map(|(_, url)| url).collect();
        assert_eq!(links, ["https://a.dev/x?y=1", "http://b.io", "file:///tmp/a.rs:3", "https://c"]);
        let (range, _) = &find_links("ab HTTPS://x.y")[0];
        assert_eq!(range.clone(), 3..14);
        assert!(find_links("https:// nothing").is_empty());
        assert_eq!(find_links("https://a/漢\0b")[0], (0..13, "https://a/漢b".to_owned()));
        assert!(is_web_url("HTTPS://x") && !is_web_url("file:///x"));
    }

    #[test]
    fn keeps_closing_brackets_that_have_an_opening() {
        let text = "https://x.invalid/a_(b) (https://x.invalid/c_(d)). [http://x.invalid/e[1]] http://x.invalid/f) see (/w/(g)/h.ts:2)";
        let links: Vec<_> = find_links(text).into_iter().map(|(_, url)| url).collect();
        assert_eq!(
            links,
            ["https://x.invalid/a_(b)", "https://x.invalid/c_(d)", "http://x.invalid/e[1]", "http://x.invalid/f", "/w/(g)/h.ts:2"],
        );
    }

    #[test]
    fn trims_a_long_run_of_unmatched_brackets_in_linear_time() {
        let text = format!("https://a.dev/x{}", ")]}".repeat(40_000));
        let started = std::time::Instant::now();
        assert_eq!(find_links(&text)[0].1, "https://a.dev/x");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn finds_paths_with_a_line() {
        let text = "--> src/a.rs:3:5 at (/w/b.ts:10) Cargo.toml:2: 12:30 localhost:3000 http://x.io/a.ts:1 src/c.rs";
        let links: Vec<_> = find_links(text).into_iter().map(|(_, url)| url).collect();
        assert_eq!(links, ["src/a.rs:3:5", "/w/b.ts:10", "Cargo.toml:2", "http://x.io/a.ts:1"]);
    }

    #[test]
    fn parses_file_links() {
        let of = |href| parse_file_link(href);
        let some = |path: &str, line| Some((path.to_owned(), line));
        assert_eq!(of("/a.ts:12:3"), some("/a.ts", Some(12)));
        assert_eq!(of("a.ts#L12-L20"), some("a.ts", Some(12)));
        assert_eq!(of("src/a.ts:4-9"), some("src/a.ts", Some(4)));
        assert_eq!(of("file:///tmp/a%20b.rs:3"), some("/tmp/a b.rs", Some(3)));
        assert_eq!(of("file://localhost/tmp/x"), some("/tmp/x", None));
        for bad in ["file://evil.com/a", "word", "a.ts:0", "https://x.io/a", "~/a.ts", "a.ts?x"] {
            assert_eq!(of(bad), None, "{bad}");
        }
        assert_eq!(resolve_under("./a.ts", Some("/w/")), Some("/w/a.ts".to_owned()));
        assert_eq!(resolve_under("a.ts", None), None);
    }
}
