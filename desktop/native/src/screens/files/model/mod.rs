use serde_json::Value;
mod document_format;
mod explorer_tree;
mod panes;

pub use document_format::{Indent, TidyRules, apply_tidy_rules, detect_indent, detect_tidy_rules, language, language_label};
pub use explorer_tree::{FileEntry, Kind, Repo, RootFolder, Row, ancestors, file_decorations, flat_rows, is_ignored, read_status, tree_rows, type_ahead};
pub use panes::{Panes, read_panes};

pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

pub fn dirname(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(0) => &trimmed[..1],
        Some(at) => &trimmed[..at],
        None => "",
    }
}

fn absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with(['/', '\\'])
        || bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
}

pub fn resolve(path: &str, root: &str) -> String {
    if absolute(path) || root.is_empty() {
        path.to_owned()
    } else {
        format!("{}/{path}", root.trim_end_matches(['/', '\\']))
    }
}

pub fn is_inside(path: &str, folder: &str) -> bool {
    path.len() > folder.len() && path.starts_with(folder) && path[folder.len()..].starts_with(['/', '\\'])
}

pub fn relative<'a>(path: &'a str, folder: &str) -> &'a str {
    if is_inside(path, folder) { &path[folder.len() + 1..] } else { path }
}

pub use crate::design::format::abbreviate_home_descendant as abbreviate_home;

pub fn path_after_move(path: &str, from: &str, to: &str) -> String {
    if path == from {
        to.to_owned()
    } else if is_inside(path, from) {
        format!("{to}{}", &path[from.len()..])
    } else {
        path.to_owned()
    }
}

pub fn is_valid_entry_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0']) && name == name.trim()
}

pub fn breadcrumbs(path: &str) -> Vec<(String, String)> {
    let separator = if path.contains('\\') { "\\" } else { "/" };
    let parts: Vec<&str> = path.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
    let root = if path.starts_with("\\\\") {
        "\\\\"
    } else if path.starts_with('/') {
        "/"
    } else {
        ""
    };
    (0..parts.len())
        .map(|index| {
            let drive = index == 0 && parts[0].len() == 2 && parts[0].ends_with(':');
            let target = format!("{root}{}{}", parts[..=index].join(separator), if drive { separator } else { "" });
            (parts[index].to_owned(), target)
        })
        .collect()
}

pub fn project_breadcrumbs(path: &str, roots: &[String]) -> Vec<(String, String)> {
    let mut crumbs = breadcrumbs(path);
    if let Some(root) = roots.iter().filter(|root| is_inside(path, root)).max_by_key(|root| root.len()) {
        let is_root_named = roots.len() > 1;
        crumbs.retain(|(_, target)| is_inside(target, root) || (is_root_named && target == root));
    }
    crumbs
}

pub const EXPLORER_MIN: f32 = 180.;
pub const EXPLORER_MAX: f32 = 480.;
pub const EXPLORER_DEFAULT: f32 = 240.;

pub fn read_explorer_width(saved: &Value) -> f32 {
    match saved.get("width").and_then(Value::as_f64) {
        Some(width) if width.is_finite() => (width as f32).clamp(EXPLORER_MIN, EXPLORER_MAX).round(),
        _ => EXPLORER_DEFAULT,
    }
}

pub fn explorer_limits(available: f32) -> (f32, f32) {
    let max = ((available - 1.) / 2.).floor().clamp(0., EXPLORER_MAX);
    (EXPLORER_MIN.min(max), max)
}

#[cfg(test)]
mod tests {
    use super::{
        FileEntry, Indent, Kind, Panes, RootFolder, ancestors, basename, breadcrumbs, detect_indent, dirname,
        explorer_limits, file_decorations, flat_rows, project_breadcrumbs, is_ignored, path_after_move, read_explorer_width, read_panes, read_status,
        relative, resolve, apply_tidy_rules, detect_tidy_rules, tree_rows, type_ahead, is_valid_entry_name, is_inside,
    };
    use super::panes::Group;
    use serde_json::json;
    use std::collections::{HashMap, HashSet};

    fn owned(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| path.to_string()).collect()
    }

    fn one(tabs: &[&str], active: &str) -> Panes {
        Panes { groups: vec![Group { tabs: owned(tabs), active: Some(active.into()), preview: None }], focused: 0 }
    }

    #[test]
    fn paths_resolve_split_validate_and_follow_moves() {
        assert_eq!(basename("/a/b.ts"), "b.ts");
        assert_eq!(dirname("/a/b.ts"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("b"), "");
        assert!(is_inside("/a/b", "/a") && !is_inside("/ab", "/a") && !is_inside("/a", "/a"));
        assert_eq!(relative("/a/b/c", "/a"), "b/c");
        assert_eq!(resolve("src/x", "/r/"), "/r/src/x");
        assert_eq!(resolve("/abs", "/r"), "/abs");
        assert_eq!(path_after_move("/a/b/c", "/a/b", "/a/z"), "/a/z/c");
        assert_eq!(path_after_move("/a/bc", "/a/b", "/a/z"), "/a/bc");
        assert!(is_valid_entry_name("x.ts") && !is_valid_entry_name("..") && !is_valid_entry_name("a/b") && !is_valid_entry_name(" a"));
        assert_eq!(
            breadcrumbs("/home/x/a.ts"),
            [("home".into(), "/home".into()), ("x".into(), "/home/x".into()), ("a.ts".into(), "/home/x/a.ts".into())]
        );
        assert_eq!(breadcrumbs("C:\\w\\a")[0], ("C:".into(), "C:\\".into()));
    }

    #[test]
    fn panes_read_the_old_single_strip_and_drop_empty_panes() {
        let old = read_panes(&json!({"tabs": ["/a", "/b", 3], "active": "/b"}));
        assert_eq!(old, one(&["/a", "/b"], "/b"));
        let unknown_active = read_panes(&json!({"tabs": ["/a"], "active": "/z"}));
        assert_eq!(unknown_active.active_tab(), Some("/a"));
        let two = read_panes(&json!({"groups": [{"tabs": []}, {"tabs": ["/a"]}], "focused": 1}));
        assert_eq!(two, one(&["/a"], "/a"));
        assert_eq!(read_panes(&json!(null)), Panes::default());
    }

    #[test]
    fn opening_closing_and_stepping_tabs() {
        let panes = Panes::default().open(&owned(&["/a", "/b", "/c"]));
        assert_eq!(panes, one(&["/a", "/b", "/c"], "/c"));
        let panes = panes.show("/b").close(&owned(&["/b"]));
        assert_eq!(panes.active_tab(), Some("/c"));
        let panes = panes.close(&owned(&["/c"]));
        assert_eq!(panes.active_tab(), Some("/a"));
        assert_eq!(panes.close(&owned(&["/a"])), Panes::default());
        let panes = one(&["/a", "/b", "/c"], "/a");
        assert_eq!(panes.step(-1).active_tab(), Some("/c"));
        assert_eq!(panes.step(1).active_tab(), Some("/b"));
        assert_eq!(Panes::default().step(1), Panes::default());
    }

    #[test]
    fn preview_tabs_are_replaced_unless_dirty_or_pinned() {
        let clean = HashSet::new();
        let panes = one(&["/a"], "/a").preview("/b", &clean);
        assert_eq!(panes.groups[0].preview.as_deref(), Some("/b"));
        let panes = panes.preview("/c", &clean);
        assert_eq!(panes.groups[0].tabs, owned(&["/a", "/c"]));
        let dirty: HashSet<String> = ["/c".to_string()].into();
        let kept = panes.preview("/d", &dirty);
        assert_eq!(kept.groups[0].tabs, owned(&["/a", "/c", "/d"]));
        assert_eq!(kept.groups[0].preview.as_deref(), Some("/d"));
        let pinned = panes.pin("/c").preview("/d", &clean);
        assert_eq!(pinned.groups[0].tabs, owned(&["/a", "/c", "/d"]));
        assert_eq!(panes.open(&owned(&["/c"])).groups[0].preview, None);
    }

    #[test]
    fn split_moves_the_tab_to_the_other_pane_and_back() {
        let panes = one(&["/a", "/b"], "/b").split(None);
        assert_eq!(panes.groups.len(), 2);
        assert_eq!(panes.groups[0], Group { tabs: owned(&["/a"]), active: Some("/a".into()), preview: None });
        assert_eq!(panes.groups[1].tabs, owned(&["/b"]));
        assert_eq!(panes.focused, 1);
        let panes = panes.open(&owned(&["/c", "/a"]));
        assert_eq!(panes.groups[1].tabs, owned(&["/b", "/c"]));
        assert_eq!(panes.focused, 0);
        let back = one(&["/a"], "/a").split(None).split(Some("/a"));
        assert_eq!(back, one(&["/a"], "/a"));
        let gone = panes.close(&owned(&["/a"]));
        assert_eq!(gone.groups.len(), 1);
        assert_eq!(gone.groups[0].tabs, owned(&["/b", "/c"]));
    }

    #[test]
    fn renames_carry_tabs_except_kept_ones() {
        let panes = one(&["/r/a/x", "/r/a/y", "/r/b"], "/r/a/x");
        let kept: HashSet<String> = ["/r/a/y".to_string()].into();
        let next = panes.renamed("/r/a", "/r/z", &kept);
        assert_eq!(next.groups[0].tabs, owned(&["/r/z/x", "/r/a/y", "/r/b"]));
        assert_eq!(next.active_tab(), Some("/r/z/x"));
    }

    #[test]
    fn explorer_width_uses_saved_value_with_available_bounds() {
        assert_eq!(read_explorer_width(&json!({"width": 999})), 480.);
        assert_eq!(read_explorer_width(&json!({"width": "x"})), 240.);
        assert_eq!(explorer_limits(1000.), (180., 480.));
        assert_eq!(explorer_limits(301.), (150., 150.));
    }

    fn file_entry(path: &str, directory: bool) -> FileEntry {
        FileEntry { name: basename(path).into(), path: path.into(), directory }
    }

    #[test]
    fn tree_rows_walk_expanded_folders_in_the_host_order() {
        let roots = vec![
            RootFolder { id: "1".into(), name: "app".into(), path: "/app".into(), available: true, repository: None },
            RootFolder { id: "2".into(), name: "gone".into(), path: "/gone".into(), available: false, repository: None },
        ];
        let children = HashMap::from([
            ("/app".to_string(), vec![file_entry("/app/src", true), file_entry("/app/node_modules", true), file_entry("/app/a.ts", false)]),
            ("/app/src".to_string(), vec![file_entry("/app/src/b.ts", false)]),
            ("/gone".to_string(), vec![file_entry("/gone/x", false)]),
        ]);
        let mut expanded: HashSet<String> = ["/app", "/gone"].map(String::from).into();
        let names = |rows: &[super::Row]| rows.iter().map(|row| (row.name.clone(), row.depth)).collect::<Vec<_>>();
        let rows = tree_rows(&roots, &children, &expanded, &|_| true);
        assert_eq!(
            names(&rows),
            [("app".into(), 0), ("src".into(), 1), ("node_modules".into(), 1), ("a.ts".into(), 1), ("gone".into(), 0)]
        );
        assert_eq!(rows[0].kind, Kind::Root);
        expanded.insert("/app/src".into());
        let ignored: HashSet<String> = ["/app/node_modules".to_string()].into();
        let rows = tree_rows(&roots, &children, &expanded, &|path| !is_ignored(path, &ignored));
        assert_eq!(
            names(&rows),
            [("app".into(), 0), ("src".into(), 1), ("b.ts".into(), 2), ("a.ts".into(), 1), ("gone".into(), 0)]
        );
    }

    #[test]
    fn flat_rows_ancestors_and_type_ahead() {
        let rows = flat_rows(&owned(&["src/a.ts", "b.md"]), "/app");
        assert_eq!(rows[0].path, "/app/src/a.ts");
        assert_eq!(rows[0].hint.as_deref(), Some("src"));
        assert_eq!(rows[1].hint.as_deref(), Some(""));
        let roots = vec![RootFolder { path: "/app".into(), ..Default::default() }];
        assert_eq!(ancestors("/app/src/x/a.ts", &roots), owned(&["/app", "/app/src", "/app/src/x"]));
        assert!(ancestors("/else/a", &roots).is_empty());
        let rows = flat_rows(&owned(&["apple", "banana", "avocado"]), "");
        assert_eq!(type_ahead(&rows, Some(0), "a"), Some(2));
        assert_eq!(type_ahead(&rows, Some(2), "a"), Some(0));
        assert_eq!(type_ahead(&rows, Some(0), "ap"), Some(0));
        assert_eq!(type_ahead(&rows, None, "B"), Some(1));
        assert_eq!(type_ahead(&rows, Some(0), "z"), None);
    }

    #[test]
    fn git_marks_count_once_per_file_and_up_the_folders() {
        let first = read_status(&json!({"branch": "main", "marks": {"/r/a/x": "M", "/r/b": "U"}, "ignored": ["/r/dist/"]})).unwrap();
        let second = read_status(&json!({"marks": {"/r/a/x": "D"}, "ignored": []})).unwrap();
        assert!(first.ignored.contains("/r/dist"));
        let (marks, folders) = file_decorations([&first, &second]);
        assert_eq!(marks["/r/a/x"], 'M');
        assert_eq!(folders["/r/a"], 1);
        assert_eq!(folders["/r"], 2);
        assert!(is_ignored("/r/dist/x/y.js", &first.ignored));
        assert!(!is_ignored("/r/distant", &first.ignored));
        assert_eq!(read_status(&json!(null)), None);
    }

    #[test]
    fn formatting_preserves_indentation_and_file_line_endings() {
        assert_eq!(detect_indent("a\n\tb\n\tc\n", "x.ts"), Indent { tabs: true, width: 4 });
        assert_eq!(detect_indent("a\n    b\n        c\n    d\n", "x.ts"), Indent { tabs: false, width: 4 });
        assert_eq!(detect_indent("/**\n * x\n */\n", "x.ts"), Indent { tabs: false, width: 2 });
        assert_eq!(detect_indent("", "Makefile"), Indent { tabs: true, width: 4 });
        assert_eq!(detect_indent("x", "a.rs"), Indent { tabs: false, width: 4 });
        let rules = detect_tidy_rules("a\nb\n", "x.ts");
        assert!(rules.trim && rules.newline);
        assert!(!detect_tidy_rules("a  \n", "x.ts").trim);
        assert!(!detect_tidy_rules("a\n", "x.md").trim);
        assert!(!detect_tidy_rules("a", "x.ts").newline);
        assert_eq!(apply_tidy_rules("a  \r\nb\t", rules), "a\r\nb\n");
        assert_eq!(apply_tidy_rules("a  ", super::TidyRules { trim: false, newline: false, crlf: false }), "a  ");
        let windows = detect_tidy_rules("a\r\nb\r\n", "x.ts");
        assert!(windows.crlf && !detect_tidy_rules("a\r\nb\n", "x.ts").crlf && !detect_tidy_rules("a\n", "x.ts").crlf);
        assert_eq!(apply_tidy_rules("a\r\nnew  \nb", windows), "a\r\nnew\r\nb\r\n");
    }

    #[test]
    fn the_breadcrumb_starts_at_the_project_and_names_the_folder_only_when_there_are_several() {
        let names = |path: &str, roots: &[&str]| {
            project_breadcrumbs(path, &owned(roots)).into_iter().map(|(name, _)| name).collect::<Vec<_>>()
        };
        assert_eq!(names("/home/a/app/src/main.rs", &["/home/a/app"]), ["src", "main.rs"]);
        assert_eq!(names("/home/a/app/src/main.rs", &["/home/a/app", "/home/a/lib"]), ["app", "src", "main.rs"]);
        assert_eq!(names("/etc/hosts", &["/home/a/app"]), ["etc", "hosts"]);
    }
}
