use std::collections::BTreeMap;

use super::basename;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Indent {
    pub tabs: bool,
    pub width: usize,
}

fn usual_indent(name: &str) -> Indent {
    let extension = name.rsplit_once('.').map(|(_, extension)| extension).unwrap_or("");
    let file = basename(name);
    if matches!(file, "Makefile" | "makefile" | "GNUmakefile") || matches!(extension, "mk" | "go") {
        Indent { tabs: true, width: 4 }
    } else if matches!(extension, "py" | "rs" | "java" | "kt" | "cs" | "php" | "swift" | "c" | "h" | "cc" | "cpp" | "hpp") {
        Indent { tabs: false, width: 4 }
    } else {
        Indent { tabs: false, width: 2 }
    }
}

pub fn detect_indent(text: &str, name: &str) -> Indent {
    let default_indent = usual_indent(name);
    let mut steps: BTreeMap<usize, usize> = BTreeMap::new();
    let (mut tabs, mut spaces, mut previous) = (0, 0, 0usize);
    for line in text.split('\n').take(2000) {
        if line.trim().is_empty() {
            continue;
        }
        let leading_whitespace = &line[..line.len() - line.trim_start_matches([' ', '\t']).len()];
        if leading_whitespace.starts_with('\t') {
            tabs += 1;
        } else if !leading_whitespace.is_empty() {
            spaces += 1;
        }
        if leading_whitespace.contains('\t') {
            continue;
        }
        let step = leading_whitespace.len().abs_diff(previous);
        if (2..=8).contains(&step) {
            *steps.entry(step).or_default() += 1;
        }
        previous = leading_whitespace.len();
    }
    if tabs > spaces {
        return Indent { tabs: true, width: 4 };
    }
    let best = steps.iter().fold(None, |best: Option<(usize, usize)>, (&step, &count)| match best {
        Some((_, most)) if most >= count => best,
        _ => Some((step, count)),
    });
    match best {
        Some((width, _)) => Indent { tabs: false, width },
        None if spaces > 0 => Indent { tabs: false, width: default_indent.width },
        None => default_indent,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TidyRules {
    pub trim: bool,
    pub newline: bool,
    pub crlf: bool,
}

pub fn detect_tidy_rules(text: &str, name: &str) -> TidyRules {
    let lower = name.to_lowercase();
    let markdown = [".md", ".mdx", ".markdown"].iter().any(|extension| lower.ends_with(extension));
    let trailing = text.split('\n').any(|line| {
        let line = line.strip_suffix('\r').unwrap_or(line);
        line.ends_with([' ', '\t'])
    });
    let crlf = text.contains("\r\n") && text.matches('\n').count() == text.matches("\r\n").count();
    TidyRules { trim: !markdown && !trailing, newline: text.is_empty() || text.ends_with('\n'), crlf }
}

pub fn apply_tidy_rules(text: &str, rules: TidyRules) -> String {
    let mut tidied = if rules.trim {
        text.split('\n')
            .map(|line| match line.strip_suffix('\r') {
                Some(line) => format!("{}\r", line.trim_end_matches([' ', '\t'])),
                None => line.trim_end_matches([' ', '\t']).to_owned(),
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        text.to_owned()
    };
    if rules.newline && !tidied.is_empty() && !tidied.ends_with('\n') {
        tidied.push('\n');
    }
    if rules.crlf {
        tidied = tidied.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    tidied
}

pub fn language(name: &str) -> Option<&'static str> {
    let lower = name.to_lowercase();
    let extension = lower.rsplit_once('.').map(|(_, extension)| extension).unwrap_or("");
    Some(match extension {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" | "jsx" => "javascript",
        "rs" => "rust",
        "py" => "python",
        "sh" | "bash" | "zsh" => "bash",
        "css" | "scss" => "css",
        "html" | "htm" | "xhtml" => "html",
        "md" | "mdx" | "markdown" => "markdown",
        "go" => "go",
        "json" | "jsonc" => "json",
        _ => return None,
    })
}

pub fn language_label(name: &str) -> Option<&'static str> {
    Some(match language(name)? {
        "typescript" => "TypeScript",
        "tsx" => "TSX",
        "javascript" => "JavaScript",
        "rust" => "Rust",
        "python" => "Python",
        "bash" => "Shell",
        "css" => "CSS",
        "html" => "HTML",
        "markdown" => "Markdown",
        "go" => "Go",
        "json" => "JSON",
        _ => return None,
    })
}
