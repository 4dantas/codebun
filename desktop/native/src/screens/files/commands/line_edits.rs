use super::*;

pub fn move_lines(text: &str, selections: &[Range<usize>], down: bool) -> Option<Change> {
    let lines = Lines::new(text);
    let blocks = lines.blocks(selections);
    let count = lines.body.len() - usize::from(lines.body.len() > 1 && lines.body.last() == Some(&""));
    if blocks.iter().any(|(first, last)| if down { *last + 1 >= count } else { *first == 0 }) {
        return None;
    }
    let mut body = lines.body.clone();
    for &(first, last) in &blocks {
        if down {
            body[first..=last + 1].rotate_right(1);
        } else {
            body[first - 1..=last].rotate_left(1);
        }
    }
    let new: String = body.iter().zip(&lines.end).flat_map(|(body, end)| [*body, *end]).collect();
    let selections = lines.remap(&new, selections, |row, column| (if down { row + 1 } else { row - 1 }, column));
    Some(Change { text: new, selections })
}

pub fn duplicate_lines(text: &str, selections: &[Range<usize>], down: bool) -> Change {
    let lines = Lines::new(text);
    let blocks = lines.blocks(selections);
    let mut new = String::with_capacity(text.len() * 2);
    for row in 0..lines.body.len() {
        new.push_str(lines.body[row]);
        new.push_str(lines.end[row]);
        if let Some(&(first, last)) = blocks.iter().find(|block| block.1 == row) {
            if lines.end[row].is_empty() {
                new.push_str(lines.line_ending());
            }
            for copy in first..=last {
                new.push_str(lines.body[copy]);
                new.push_str(if copy == last { lines.end[last] } else { lines.end[copy] });
            }
        }
    }
    let selections = lines.remap(&new, selections, |row, column| {
        let before: usize = blocks.iter().filter(|block| block.1 < row).map(|block| block.1 - block.0 + 1).sum();
        let own = blocks.iter().find(|block| block.0 <= row && row <= block.1 + usize::from(column == 0));
        let below = match own {
            Some(&(first, last)) if down => last - first + 1,
            _ => 0,
        };
        let taken = own.filter(|block| row > block.1).map_or(0, |block| block.1 - block.0 + 1);
        (row + before - taken + below, column)
    });
    Change { text: new, selections }
}

pub fn comment_marks(name: &str) -> Option<(&'static str, &'static str)> {
    let lower = name.to_lowercase();
    if matches!(lower.as_str(), "dockerfile" | "makefile" | ".gitignore" | ".env") {
        return Some(("#", ""));
    }
    Some(match lower.rsplit_once('.')?.1 {
        "ts" | "mts" | "cts" | "tsx" | "js" | "mjs" | "cjs" | "jsx" | "rs" | "go" | "jsonc" | "json" | "c" | "h" | "cpp"
        | "hpp" | "cc" | "java" | "kt" | "swift" | "scss" | "less" | "php" | "proto" | "zig" => ("//", ""),
        "py" | "sh" | "bash" | "zsh" | "fish" | "toml" | "yaml" | "yml" | "rb" | "pl" | "r" | "conf" | "ini" | "env" => ("#", ""),
        "sql" | "lua" | "hs" | "elm" => ("--", ""),
        "html" | "htm" | "xhtml" | "xml" | "svg" | "md" | "mdx" | "markdown" | "vue" => ("<!--", "-->"),
        "css" => ("/*", "*/"),
        _ => return None,
    })
}

pub(super) fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

fn remove_comment(line: &mut String, open: &str, close: &str) -> (usize, usize) {
    let column = indent_of(line);
    let length = open.len() + usize::from(line[column + open.len()..].starts_with(' '));
    line.replace_range(column..column + length, "");
    if !close.is_empty() {
        let end = line.trim_end().len() - close.len();
        let start = if line[..end].ends_with(' ') && end > column { end - 1 } else { end };
        line.replace_range(start..end + close.len(), "");
    }
    (column, length)
}

pub fn toggle_comment(text: &str, selections: &[Range<usize>], (open, close): (&str, &str)) -> Change {
    let lines = Lines::new(text);
    let rows: Vec<usize> = lines.blocks(selections).into_iter().flat_map(|(first, last)| first..=last).collect();
    let mut chosen: Vec<usize> = rows.iter().copied().filter(|row| !lines.body[*row].trim().is_empty()).collect();
    let commented = !chosen.is_empty()
        && chosen.iter().all(|row| {
            let line = lines.body[*row].trim();
            line.starts_with(open) && line.ends_with(close) && line.len() >= open.len() + close.len()
        });
    if chosen.is_empty() {
        chosen = rows;
    }
    let indent = chosen.iter().map(|row| indent_of(lines.body[*row])).min().unwrap_or(0);

    let mut body: Vec<String> = lines.body.iter().map(|line| line.to_string()).collect();
    let mut moved = std::collections::HashMap::new();
    for &row in &chosen {
        let line = &mut body[row];
        if commented {
            moved.insert(row, remove_comment(line, open, close));
        } else {
            let column = indent.min(indent_of(line));
            let mark = format!("{open} ");
            line.insert_str(column, &mark);
            if !close.is_empty() {
                line.push(' ');
                line.push_str(close);
            }
            moved.insert(row, (column, mark.len()));
        }
    }
    let new: String = body.iter().zip(&lines.end).flat_map(|(body, end)| [body.as_str(), *end]).collect();
    let selections = lines.remap(&new, selections, |row, column| {
        let column = match moved.get(&row) {
            Some(&(at, length)) if commented && column > at => at.max(column.saturating_sub(length)),
            Some(&(at, length)) if !commented && column >= at => column + length,
            _ => column,
        };
        (row, column)
    });
    Change { text: new, selections }
}
