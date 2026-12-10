
fn fold_char(character: char) -> Option<char> {
    if ('\u{300}'..='\u{36f}').contains(&character) {
        return None;
    }
    let lower = character.to_lowercase().next().unwrap_or(character);
    Some(match lower {
        'á' | 'à' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'é' | 'è' | 'ê' | 'ë' => 'e',
        'í' | 'ì' | 'î' | 'ï' => 'i',
        'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
        'ú' | 'ù' | 'û' | 'ü' => 'u',
        'ç' => 'c',
        'ñ' => 'n',
        'ý' | 'ÿ' => 'y',
        other => other,
    })
}

pub fn fold(text: &str) -> String {
    text.chars().filter_map(fold_char).collect()
}

fn folded(text: &str) -> Vec<char> {
    text.chars().filter_map(fold_char).collect()
}

fn wanted(query: &str) -> Vec<char> {
    folded(query).into_iter().filter(|c| !c.is_whitespace()).collect()
}

fn is_word_boundary(c: char) -> bool {
    c.is_whitespace() || matches!(c, '/' | '.' | '_' | '-')
}

fn best_alignment(query: &str, text: &str) -> (usize, Vec<usize>) {
    let wanted = wanted(query);
    let within = folded(text);
    let mut best = (usize::from(wanted.is_empty()), Vec::new());
    let Some(&first) = wanted.first() else { return best };
    for from in (0..within.len()).filter(|&at| within[at] == first) {
        let (mut score, mut at, mut streak) = (0, from, 0);
        let mut found = Vec::with_capacity(wanted.len());
        for &letter in &wanted {
            let Some(index) = within[at..].iter().position(|&candidate| candidate == letter).map(|offset| at + offset) else {
                return best;
            };
            streak = if index == at && score > 0 { streak + 1 } else { 0 };
            let word_start = index == 0 || is_word_boundary(within[index - 1]);
            score += 1 + streak * 2 + if word_start { 3 } else { 0 };
            found.push(index);
            at = index + 1;
        }
        if score > best.0 {
            best = (score, found);
        }
    }
    best
}

pub fn fuzzy(query: &str, text: &str) -> usize {
    best_alignment(query, text).0
}

pub fn rank(query: &str, title: &str, hint: &str, keywords: &str) -> usize {
    let rest = format!("{hint} {keywords}");
    let wanted: String = wanted(query).into_iter().collect();
    let starts = !wanted.is_empty() && fold(&rest).split(is_word_boundary).any(|word| word.starts_with(&wanted));
    (fuzzy(query, title) * 2).max(fuzzy(query, &rest) * if starts { 2 } else { 1 })
}

pub fn marks(query: &str, text: &str, loose: bool) -> Vec<(usize, usize)> {
    let wanted = folded(query.trim());
    let within = folded(text);
    if wanted.is_empty() || within.len() != text.chars().count() {
        return Vec::new();
    }
    if let Some(at) = within.windows(wanted.len()).position(|window| window == wanted) {
        return vec![(at, at + wanted.len())];
    }
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    if !loose {
        return ranges;
    }
    for index in best_alignment(query, text).1 {
        match ranges.last_mut() {
            Some(last) if last.1 == index => last.1 += 1,
            _ => ranges.push((index, index + 1)),
        }
    }
    ranges
}

pub fn closeness(query: &str, name: &str) -> usize {
    let wanted = folded(query.trim());
    let within = folded(name);
    if wanted.is_empty() {
        return 0;
    }
    let mut found = 0;
    for (at, window) in within.windows(wanted.len()).enumerate() {
        if window == wanted {
            if at == 0 || is_word_boundary(within[at - 1]) {
                return 3;
            }
            found = 2;
        }
    }
    found
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Scope {
    Files,
    Text,
    Symbols,
    Sessions,
    Tasks,
    Commands,
    Views,
}

#[derive(Debug, PartialEq)]
pub enum Query<'a> {
    Search(Option<Scope>, &'a str),
    Slash(&'a str),
    Line(&'a str),
}

pub fn parse(query: &str) -> Query<'_> {
    let typed = query.trim();
    if typed.starts_with('/') {
        return Query::Slash(typed);
    }
    if let Some(line) = typed.strip_prefix(':').filter(|line| line.bytes().all(|b| b.is_ascii_digit())) {
        return Query::Line(line);
    }
    for (prefix, scope) in [('>', Scope::Commands), ('#', Scope::Symbols), ('%', Scope::Text), ('@', Scope::Sessions)] {
        if let Some(rest) = typed.strip_prefix(prefix) {
            return Query::Search(Some(scope), rest.trim());
        }
    }
    Query::Search(None, typed)
}

#[cfg(test)]
mod tests {
    use super::{Query, Scope, closeness, fuzzy, marks, parse, rank};

    fn shown(query: &str, text: &str, loose: bool) -> Vec<String> {
        marks(query, text, loose)
            .into_iter()
            .map(|(from, to)| text.chars().skip(from).take(to - from).collect())
            .collect()
    }

    #[test]
    fn marks_names_the_whole_query_else_the_fuzzy_letters() {
        assert_eq!(shown("sessao", "Nova sessão", false), ["sessão"]);
        assert_eq!(shown(" Total ", "return total + 2;", false), ["total"]);
        assert_eq!(shown("nvses", "Nova sessão", true), ["N", "v", "ses"]);
        assert!(shown("nvses", "Nova sessão", false).is_empty());
        assert_eq!(shown("insp", "Show or hide the inspector", true), ["insp"]);
        assert!(marks("xyz", "Nova sessão", true).is_empty());
        assert!(marks("", "Nova sessão", false).is_empty());
        assert!(marks("sessao", "Nova sessa\u{303}o", false).is_empty());
        assert!(fuzzy("sessao", "Nova sessa\u{303}o") > 0);
    }

    #[test]
    fn ranking_prefers_titles_word_starts_and_whole_keywords() {
        assert!(fuzzy("ns", "Nova sessão") > fuzzy("ns", "Consulta"));
        assert_eq!(fuzzy("zz", "Nova sessão"), 0);
        assert!(rank("open", "Abrir…", "", "open file abrir") > rank("open", "Mostrar ou ocultar o painel", "", ""));
        assert_eq!(closeness("tot", "totals.ts"), 3);
        assert_eq!(closeness("sessao", "Nova Sessão"), 3);
        assert_eq!(closeness("otal", "totals.ts"), 2);
        assert_eq!(closeness("tot", "Mostrar ou ocultar o terminal"), 0);
        assert_eq!(closeness("", "totals.ts"), 0);
    }

    #[test]
    fn parse_reads_the_prefix() {
        assert_eq!(parse("  totals "), Query::Search(None, "totals"));
        assert_eq!(parse("> term"), Query::Search(Some(Scope::Commands), "term"));
        assert_eq!(parse("@checkout"), Query::Search(Some(Scope::Sessions), "checkout"));
        assert_eq!(parse("/model opus"), Query::Slash("/model opus"));
        assert_eq!(parse("# todo"), Query::Search(Some(Scope::Symbols), "todo"));
        assert_eq!(parse("%todo"), Query::Search(Some(Scope::Text), "todo"));
        assert_eq!(parse(":42"), Query::Line("42"));
        assert_eq!(parse(":a"), Query::Search(None, ":a"));
    }
}
