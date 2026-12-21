use gpui_kit::*;

mod dialog;
mod overlay;
mod patch;
mod round;
mod tab;

pub use dialog::open;
pub(super) use patch::unified;
pub(super) use dialog::open_here;
pub(super) use overlay::overlay;
pub(super) use round::watch;
pub(super) use tab::{TabReview, attach, band, changed, keep_action, next_action, previous_action, refresh_spacers, register, undo_action};

actions!(files, [KeepHunk, UndoHunk, NextHunk, PreviousHunk, RoundChanges]);

pub(super) fn init(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("alt-y", KeepHunk, Some("Files")),
        KeyBinding::new("alt-u", UndoHunk, Some("Files")),
        KeyBinding::new("alt-]", NextHunk, Some("Files")),
        KeyBinding::new("alt-[", PreviousHunk, Some("Files")),
        KeyBinding::new("ctrl-shift-r", RoundChanges, Some("Files")),
    ]);
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::patch::{adjacent_hunk, base_keeping_touched_hunks, base_with_hunk_kept, hunk_at_row, hunks, parse_patch, reverse_apply, text_with_hunk_undone, track_edited_rows};
    use super::round::Round;
    use super::tab::undo_hunks;

    const PATCH: &str = "diff --git a/src/a.rs b/src/a.rs
index 1..2 100644
--- a/src/a.rs
+++ b/src/a.rs
@@ -1,4 +1,4 @@
 one
-two
+TWO
 three
 four
@@ -8,2 +8,3 @@ fn x
 eight
+eight and a half
 nine
\\ No newline at end of file
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
";

    #[test]
    fn a_patch_is_read_and_undone_back_to_the_checkpoint() {
        let files = parse_patch(PATCH);
        assert_eq!(files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["src/a.rs", "new.txt", "img.png"]);
        assert!(files[1].created && files[2].binary && !files[0].created);
        let after = "one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\neight and a half\nnine";
        let before = reverse_apply(after, &files[0].hunks).unwrap();
        assert_eq!(before, "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine");
        assert_eq!(reverse_apply("hello\nworld\n", &files[1].hunks).unwrap(), "");
        assert_eq!(reverse_apply("one\nchanged\nthree\nfour\n", &files[0].hunks), None);
    }

    #[test]
    fn hunks_are_whole_lines_with_what_they_replaced() {
        let base = "a\nb\nc\nd\ne\n";
        let text = "a\nB\nc\nd\ne\nf\n";
        let found = hunks(base, text);
        assert_eq!(found.len(), 2);
        assert_eq!((found[0].old.clone(), found[0].new.clone()), (1..2, 1..2));
        assert_eq!(found[0].removed.as_ref(), "b\n");
        assert_eq!(&text[found[0].new_bytes.clone()], "B\n");
        assert_eq!((found[1].old.clone(), found[1].new.clone()), (5..5, 5..6));
        let gone = hunks("a\nb\nc\n", "a\nc\n");
        assert_eq!((gone[0].old.clone(), gone[0].new.clone(), gone[0].removed.as_ref()), (1..2, 1..1, "b\n"));
        assert!(hunks(text, text).is_empty());
    }

    #[test]
    fn undoing_a_hunk_keeps_the_others() {
        let base = "a\nb\nc\nd\ne\n";
        let text = "a\nB\nc\nd\nE\nnew\n";
        let found = hunks(base, text);
        assert_eq!(found.len(), 2);
        let undone = text_with_hunk_undone(text, &found[1]);
        assert_eq!(undone, "a\nB\nc\nd\ne\n");
        let left = hunks(base, &undone);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].removed.as_ref(), "b\n");
        let kept = base_with_hunk_kept(base, text, &found[0]);
        assert_eq!(kept, "a\nB\nc\nd\ne\n");
        assert_eq!(hunks(&kept, text).len(), 1);
    }

    #[test]
    fn editing_inside_a_hunk_keeps_it() {
        let base = "a\nb\nc\nd\ne\n";
        let text = "a\nBx\nc\nd\nE\n";
        let mut rows = Vec::new();
        track_edited_rows(&mut rows, 1, 1, 1);
        let base = base_keeping_touched_hunks(base, text, &rows).unwrap();
        let left = hunks(&base, text);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].new, 4..5);
        assert_eq!(base_keeping_touched_hunks(&base, text, &[2]), None);
    }

    #[test]
    fn edited_rows_follow_later_edits() {
        let mut rows = vec![2, 5, 9];
        track_edited_rows(&mut rows, 3, 3, 5);
        assert_eq!(rows, [2, 3, 4, 5, 7, 11]);
        let mut rows = vec![1, 6, 10];
        track_edited_rows(&mut rows, 4, 7, 4);
        assert_eq!(rows, [1, 4, 7]);
    }

    #[test]
    fn a_tab_shows_the_round_and_undoes_or_keeps_its_hunks() {
        use gpui_kit::{AppContext as _, WindowOptions, platform};
        use serde_json::json;

        use crate::host::bridge::Bridge;
        use crate::host::model::Model;
        use crate::screens::files::{Files, init};
        use crate::design::theme::Theme;

        let after = "one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nEIGHT\nnine\n";
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n@@ -7,3 +7,4 @@\n seven\n eight\n+EIGHT\n nine\n";
        let replay_answers = json!({"answers": {
            "fileRead": {"size": after.len(), "mtimeMs": 1, "binary": false, "truncated": false, "text": after},
            "checkpointList": [{"ref": "refs/codebun/checkpoints/c1/3", "number": 3, "rootId": "r", "rootName": "r", "createdAt": "2026-12-03T10:00:00Z"}],
            "checkpointReview": {"patch": patch, "truncated": false, "latin1Paths": ["a.txt"]},
            "fileSave": 2,
        }});
        let path = "/nowhere/a.txt".to_owned();
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, cx| {
                model.apply("snapshot", json!({
                    "version": 1,
                    "conversation": {"id": "c1", "workspace": {"id": "w", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/nowhere", "repository": "/nowhere"}]}},
                    "principal": {"busy": false, "engine": "codex"},
                    "plugins": [{"id": "codex", "name": "Codex"}],
                }), &mut Default::default(), cx);
            });
            init(cx);
            let mut files = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| Files::new(model, window, cx));
                files = Some(view.clone());
                view
            })
            .unwrap();
            let files = files.unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(400));
                cx.update(|cx| window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], false, window, cx))).unwrap());
                pause().await;
                let tab = cx.update(|cx| files.read(cx).tabs[&path].clone());
                cx.update(|cx| {
                    assert_eq!(cx.global::<Round>().title("pt", Theme::global(cx)), "Rodada 3 do Codex");
                    let hunks = tab.read(cx).review.hunks.clone();
                    assert_eq!(hunks.iter().map(|hunk| hunk.new.clone()).collect::<Vec<_>>(), [1..2, 8..9]);
                    let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                    window.update(cx, |_, window, cx| tab.update(cx, |tab, cx| undo_hunks(tab, 0..1, window, cx))).unwrap();
                });
                pause().await;
                let editor = cx.update(|cx| tab.read(cx).editor.clone().unwrap());
                cx.update(|cx| {
                    assert_eq!(editor.read(cx).value().as_ref(), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nEIGHT\nnine\n");
                    assert!(!tab.read(cx).dirty, "a clean tab is saved after the undo");
                    assert_eq!(tab.read(cx).review.hunks.len(), 1);
                    assert!(tab.read(cx).saves_in_latin1(), "undoing restores the encoding from before the round");
                    window
                        .update(cx, |_, window, cx| {
                            editor.update(cx, |editor, cx| {
                                let at = editor.value().find("EIGHT").unwrap() + 5;
                                editor.set_selected_range(at..at, cx);
                                editor.replace("!", window, cx);
                            })
                        })
                        .unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    assert!(tab.read(cx).review.hunks.is_empty(), "an edited hunk is kept");
                    let base = cx.global::<Round>().file(&path).and_then(|file| file.base.clone()).unwrap();
                    assert!(base.contains("EIGHT!\n") && base.contains("two\n"));
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn the_caret_finds_its_hunk_and_steps_round() {
        let found = hunks("a\nb\nc\nd\ne\nf\n", "a\nB\nc\nd\nf\n");
        assert_eq!(hunk_at_row(&found, 1), Some(0));
        assert_eq!(hunk_at_row(&found, 4), Some(1));
        assert_eq!(hunk_at_row(&found, 2), Some(1));
        assert_eq!(adjacent_hunk(&found, 1, true), Some(1));
        assert_eq!(adjacent_hunk(&found, 4, true), Some(0));
        assert_eq!(adjacent_hunk(&found, 1, false), Some(1));
        assert_eq!(adjacent_hunk(&found, 4, false), Some(0));
    }
}
