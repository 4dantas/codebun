use std::sync::mpsc;
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use futures::channel::mpsc::{UnboundedReceiver, unbounded};
use futures::future::{Either, select};
use gpui_kit::{App, AppContext as _, AsyncApp, Entity, Subscription, platform};

use super::caret::mark;
use super::frames::{fenced, to_csv, to_markdown};
use super::scan::{Change, Scan};
use super::file_reach::{leads_nowhere, reachable_sources, record_unreachable};
use super::{MarkdownView, Reparsed, allowed, external_url};

const SECTION: &str = "\
### Streaming a response

A paragraph with **bold text**, *emphasis* and `inline code`. Its second sentence
has a [link](https://example.com). The rest wraps across a line of prose.

3. An item
   - An indented item
   - [x] A completed task
4. The next item

```rust
fn print_status() {
    println!(\"Streaming works\");
}
```

| Name | Value |
| --- | ---: |
| Rows | 10 |
| Columns | 2 |

";

#[test]
fn only_http_and_https_leave_the_transcript() {
    for url in ["https://example.com", "HTTP://example.com"] {
        assert!(external_url(url), "{url}");
    }
    for url in [
        "javascript:alert(1)",
        "file:///private",
        "data:text/html,x",
        "//example.com",
        "mailto:team@example.com",
        "https:example.com",
        "éhttps://example.com",
    ] {
        assert!(!external_url(url), "{url}");
    }
}

#[test]
fn copies_a_table_as_the_transcript_does() {
    let rows: Vec<Vec<String>> = [["Name", "Note"], ["a,b", "say \"x|y\""]]
        .iter()
        .map(|row| row.iter().map(|cell| cell.to_string()).collect())
        .collect();
    assert_eq!(to_csv(&rows), "Name,Note\n\"a,b\",\"say \"\"x|y\"\"\"");
    assert_eq!(
        to_markdown(&rows),
        "| Name | Note |\n| --- | --- |\n| a,b | say \"x\\|y\" |"
    );
    assert_eq!(to_markdown(&[]), "");
}

#[test]
fn reads_what_the_frames_and_the_caret_need_from_the_source() {
    assert_eq!(fenced("ts", "a ``` b"), "````ts\na ``` b");
    let ends_in_prose = |text: &str| Scan::new(text).ends_in_prose();
    for prose in [
        "text", "text\n\n", "- item", "```\ncode\n```\n\nafter", "## Head", "1. step\n   more",
        "- a\n\n- b", "a | b\n\nNext", "> ~~~\n> x\n> ~~~\n\nafter",
    ] {
        assert!(ends_in_prose(prose), "{prose}");
    }
    for other in [
        "", "```", "```\nopen", "```\ncode\n```", "| a |", "a | b", "> quoted", "- > quoted",
        "````\n```\nstill code", "- ```\n  code", "$$\nx^2", "$$$\nx", "a\n\n    indented",
        "a\n\n \tfoo", "- a\n  - nested", "- ", "1.", "##", "Title\n===", "---",
        "~~~\n> ~~~\nabc",
        "| A | B |\n|---|---|\nabc",
        "[r]\n\n[r]: https://example.org",
    ] {
        assert!(!ends_in_prose(other), "{other}");
    }
    let marked = |text: &str| {
        let mut source = text.to_owned();
        mark(&mut source);
        source
    };
    assert_eq!(marked("Some text\n"), "Some text<codebun:caret>");
    assert_eq!(marked("Some text  "), "Some text <codebun:caret>");
    assert_eq!(marked("a \\ "), "a \\ <codebun:caret>");
    assert_eq!(marked("a \\"), "a \\\\<codebun:caret>");
    assert_eq!(marked("a \\\\"), "a \\\\<codebun:caret>");
    assert!(Scan::new("intro\n  12. item").ordered);
    assert!(!Scan::new("version 1. then\n1.5 GB\n- item\n```\n1. code\n```").ordered);
}

#[test]
fn splits_only_before_a_paragraph_after_a_blank_line() {
    let split = |text: &str| {
        let mut scan = Scan::default();
        for end in (1..=text.len()).filter(|end| text.is_char_boundary(*end)) {
            scan.update(&text[..end]);
        }
        assert_eq!(scan.split, Scan::new(text).split, "{text:?}");
        scan.split
    };
    assert_eq!(split("Intro.\n\nNext one"), 8);
    assert_eq!(split("Intro.\n\n## Head\n\nText\n\nMore\n\n- a\n\n- b"), 23);
    assert_eq!(split("a\n\n```\n\nx\n```"), 0);
    assert_eq!(split("a\n\n$$\nx\n\nAlpha\n$$"), 0);
    assert_eq!(split("a\n\n~~~\n> ~~~\n\nAlpha"), 0);
    assert_eq!(split("## Head\n\nText"), 0);
    assert_eq!(split("a\n\n---\n\nText"), 0);
    assert_eq!(split("A\n\u{a0}\nBeta"), 0);
    for after in ["- b", "2. b", "> b", "| b |", "    b", "1"] {
        assert_eq!(split(&format!("a\n\n{after}")), 0, "{after}");
    }
    assert_eq!(split("No blank line\nhere"), 0);
}

#[test]
fn only_a_definition_line_outside_code_counts() {
    for definition in [
        "[a]: https://example.com",
        "   [a b]: /x",
        "> [a]: /x",
        "- [a]: /x",
        "1. > [^note]: text",
        "[a\\]b]: /ok",
        "```\ncode\n```\n[a]: /x",
        "```x``` is inline\n[a]: /x",
    ] {
        assert!(Scan::new(definition).definition, "{definition}");
    }
    for other in [
        "Use max-[820px]:hidden here.",
        "const x = { [q.id]: value };",
        "def totals() -> dict[str, int]:",
        "    [a]: indented code",
        " \t[a]: indented by a tab",
        "- [ ] task: item",
        "```ts\n[q.id]: value,\n```",
        "~~~\n```\n[a]: still fenced\n~~~",
        "> ```\n> [a]: quoted code\n> ```",
    ] {
        assert!(!Scan::new(other).definition, "{other}");
    }

    let fenced = "```py\n[a]: x\n```\nafter\n";
    let mut scan = Scan::default();
    for end in 1..=fenced.len() {
        scan.update(&fenced[..end]);
    }
    assert!(!scan.definition);
    assert_eq!(scan.update("another text"), Change::Replaced);
    assert_eq!(
        scan.update("another text\n"),
        Change::Appended { line: true }
    );
}

#[test]
fn a_long_message_with_definitions_stays_on_screen() {
    run_headless(feed_definitions);
}

const NOT_DEFINITIONS: &str = "\
Use max-[820px]:hidden, `{ [q.id]: value }` and `-> dict[str, int]:`.

```ts
[q.id]: value,
```
";

async fn feed_definitions(cx: &mut AsyncApp) -> anyhow::Result<()> {
    let prose = "A paragraph long enough to push the message past the synchronous limit.\n\n";
    let start = format!(
        "See [the guide].\n\n[the guide]: https://example.com\n\n{}",
        prose.repeat(75)
    );
    anyhow::ensure!(start.len() > 4 * 1024, "must parse in the background");
    let (view, _observe, mut updates) = cx.update(|cx| watch(&start, cx));
    committed(&mut updates, "synchronous limit.").await?;
    let shown = |cx: &mut AsyncApp| {
        cx.update(|cx| {
            view.read(cx)
                .body
                .read(cx)
                .rendered_text()
                .as_str()
                .to_owned()
        })
    };
    let before = shown(cx).len();
    anyhow::ensure!(before > 4 * 1024, "initial parse missing");

    let line = format!("{start}Token and a new line\n");
    view.update(cx, |view, cx| view.set_text(&line, cx));
    anyhow::ensure!(shown(cx).len() >= before, "the message went blank");
    committed(&mut updates, "Token and a new line").await?;
    anyhow::ensure!(
        shown(cx).starts_with("See the guide."),
        "the definition was lost"
    );

    let open = format!("{line}\nRead ");
    let last = format!("{open}[the guide]");
    view.update(cx, |view, cx| {
        view.set_writing(true, cx);
        view.set_text(&open, cx);
    });
    committed(&mut updates, "Read").await?;
    view.update(cx, |view, cx| view.set_text(&last, cx));
    committed(&mut updates, "Read [the guide]").await?;
    view.update(cx, |view, cx| view.set_writing(false, cx));
    anyhow::ensure!(shown(cx).len() >= before, "the message went blank");
    committed(&mut updates, "Read the guide").await?;

    let mut text = String::new();
    let plain = cx.update(|cx| cx.new(|cx| MarkdownView::new("", cx)));
    for chunk in NOT_DEFINITIONS.split_inclusive(' ') {
        text.push_str(chunk);
        plain.update(cx, |view, cx| view.set_text(&text, cx));
        anyhow::ensure!(
            !plain.read_with(cx, |view, _| view.padded || view.scan.definition),
            "parsed whole after {chunk:?}"
        );
    }
    Ok(())
}

#[test]
fn a_long_message_tells_its_block_when_its_parse_lands() {
    run_headless(async |cx| {
        let text = "A paragraph long enough to push the message past the synchronous limit.\n\n".repeat(75);
        let (told, mut reparsed) = unbounded();
        let (view, _subscription) = cx.update(|cx| {
            let view = cx.new(|cx| MarkdownView::new(&text, cx));
            let subscription = cx.subscribe(&view, move |view, _: &Reparsed, cx| {
                let _ = told.unbounded_send(view.read(cx).body.read(cx).rendered_text().len());
            });
            (view, subscription)
        });
        let parsed = reparsed.next().await.ok_or_else(|| anyhow::anyhow!("never told"))?;
        anyhow::ensure!(parsed > 4 * 1024, "told before the parse landed: {parsed} bytes");
        drop(view);
        Ok(())
    });
}

type Updates = UnboundedReceiver<String>;

fn watch(text: &str, cx: &mut App) -> (Entity<MarkdownView>, Subscription, Updates) {
    let view = cx.new(|cx| MarkdownView::new(text, cx));
    let body = view.read(cx).body.clone();
    let (changed, updates) = unbounded();
    let observe = cx.observe(&body, move |body, cx| {
        let _ = changed.unbounded_send(body.read(cx).rendered_text().as_str().to_owned());
    });
    (view, observe, updates)
}

async fn committed(updates: &mut Updates, end: &str) -> anyhow::Result<()> {
    loop {
        let text = updates
            .next()
            .await
            .ok_or_else(|| anyhow::anyhow!("Markdown state was dropped"))?;
        anyhow::ensure!(!text.is_empty(), "an empty document was committed");
        let text = text.trim_end();
        if text.strip_suffix("codebun:caret").unwrap_or(text).ends_with(end) {
            return Ok(());
        }
    }
}

pub(super) fn run_headless(test: impl AsyncFnOnce(&mut AsyncApp) -> anyhow::Result<()> + 'static) {
    let (done, result) = mpsc::channel();
    platform::headless().run(move |cx| {
        let timeout = cx.background_executor().timer(Duration::from_secs(10));
        cx.spawn(async move |cx| {
            let result = match select(Box::pin(test(cx)), timeout).await {
                Either::Left((result, _)) => result,
                Either::Right(_) => Err(anyhow::anyhow!(
                    "Markdown parser did not publish its update"
                )),
            };
            done.send(result).unwrap();
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
    result.try_recv().unwrap().unwrap();
}

#[test]
fn streams_markdown_without_a_window() {
    run_headless(feed_markdown);
}

async fn feed_markdown(cx: &mut AsyncApp) -> anyhow::Result<()> {
    let source = SECTION.repeat(10);
    anyhow::ensure!(
        source.is_ascii(),
        "timing input must have one byte per character"
    );
    let (view, _observe, mut updates) = cx.update(|cx| {
        let view = cx.new(|cx| MarkdownView::new("", cx));
        let body = view.read(cx).body.clone();
        let (changed, updates) = unbounded();
        let observe = cx.observe(&body, move |body, cx| {
            let _ = changed.unbounded_send(body.read(cx).rendered_text().source().len());
        });
        (view, observe, updates)
    });

    let mut calls = Vec::new();
    let mut commits = Vec::new();
    for end in (20..source.len()).step_by(20).chain([source.len()]) {
        let start = Instant::now();
        view.update(cx, |view, cx| view.set_text(&source[..end], cx));
        calls.push(start.elapsed());

        loop {
            let length = updates
                .next()
                .await
                .ok_or_else(|| anyhow::anyhow!("Markdown state was dropped"))?;
            if length == end {
                break;
            }
        }
        commits.push(start.elapsed());
    }

    cx.update(|cx| -> anyhow::Result<()> {
        let streamed = view.read(cx).body.read(cx).rendered_text();
        let full = cx.new(|cx| MarkdownView::new(&source, cx));
        let full = full.read(cx).body.read(cx).rendered_text();
        anyhow::ensure!(
            streamed.source() == source,
            "parser lost some of the source"
        );
        anyhow::ensure!(
            streamed.as_str() == full.as_str(),
            "streamed Markdown differs from a full parse"
        );
        for expected in [
            "bold text",
            "An indented item",
            "fn print_status",
            "Columns 2",
        ] {
            anyhow::ensure!(streamed.as_str().contains(expected), "missing {expected}");
        }
        Ok(())
    })?;

    println!(
        "Markdown stream: {} bytes, {} updates (20 bytes each, plus any remainder)",
        source.len(),
        calls.len()
    );
    report("set_text", calls);
    report("set_text to parse notification", commits);

    let replacement = "An earlier [reference].\n\nEnding.";
    view.update(cx, |view, cx| view.set_text(replacement, cx));
    let definitions =
        format!("{replacement}\n\n[reference]: https://example.com\n\nA later [reference].");
    view.update(cx, |view, cx| view.set_text(&definitions, cx));
    cx.update(|cx| {
        let rendered = view.read(cx).body.read(cx).rendered_text();
        anyhow::ensure!(
            rendered.as_str().contains("An earlier reference."),
            "older reference was not resolved"
        );
        anyhow::ensure!(
            rendered.as_str().contains("A later reference."),
            "newer reference was not resolved"
        );
        Ok(())
    })
}

fn report(label: &str, mut times: Vec<Duration>) {
    times.sort_unstable();
    let mean = times.iter().sum::<Duration>().as_secs_f64() * 1e6 / times.len() as f64;
    let p95 = times[(times.len() * 95).div_ceil(100) - 1].as_secs_f64() * 1e6;
    println!("{label}: mean {mean:.1} µs, p95 {p95:.1} µs");
}

#[test]
fn a_reply_replaced_by_what_its_body_shows_drops_its_head() {
    run_headless(async |cx| {
        let intro = "A finished paragraph of prose, which the head of the reply takes.\n\n".repeat(30);
        let tail = "Final\n\n~~~\nx\n~~~\n";
        let text = format!("{intro}{tail}");
        let view = cx.update(|cx| cx.new(|cx| MarkdownView::new("", cx)));
        view.update(cx, |view, cx| {
            view.set_writing(true, cx);
            view.set_text(&text[..intro.len() + 5], cx);
        });
        view.update(cx, |view, cx| {
            view.head.as_ref().expect("a head").drawn.set(true);
            view.set_text(&text, cx);
        });
        while !view.read_with(cx, |view, _| view.head.as_ref().is_some_and(|head| head.shown > 0)) {
            cx.background_executor().timer(Duration::from_millis(5)).await;
        }
        view.update(cx, |view, cx| view.set_text(tail, cx));
        anyhow::ensure!(
            view.read_with(cx, |view, _| view.head.is_none() && !view.merging),
            "the head of the replaced reply stayed"
        );
        Ok(())
    });
}

#[test]
fn only_the_web_and_local_files_are_links() {
    for url in ["https://example.com", "HTTP://example.com", "/tmp/a.rs:3", "docs/a.md", "file:///tmp/a.md"] {
        assert!(allowed(url), "{url}");
    }
    for url in ["javascript:alert(1)", "vscode://open", "smb://host/share", "file://host/share", "mailto:a@b.c", "//host/x"] {
        assert!(!allowed(url), "{url}");
    }
}

#[test]
fn a_file_the_host_cannot_resolve_is_no_longer_a_link() {
    run_headless(async |cx| {
        cx.update(|cx| {
            let reply = "See `/tmp/cb/followups.md` and [the catalog](src/catalog.ts:4).";
            assert!(!leads_nowhere("/tmp/cb/followups.md", cx));
            assert_eq!(reachable_sources(reply, cx).len(), 2);
            record_unreachable(vec!["/tmp/cb/followups.md".to_owned()], cx);
            assert!(leads_nowhere("/tmp/cb/followups.md", cx));
            assert!(leads_nowhere("file:///tmp/cb/followups.md#L3", cx));
            assert!(!leads_nowhere("src/catalog.ts:4", cx));
            assert!(!leads_nowhere("https://example.com/tmp/cb/followups.md", cx));
            let labels: Vec<String> = reachable_sources(reply, cx).into_iter().map(|source| source.label).collect();
            assert_eq!(labels, ["catalog.ts"]);
        });
        Ok(())
    });
}
