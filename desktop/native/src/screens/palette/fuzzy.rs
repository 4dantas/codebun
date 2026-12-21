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

pub fn read_query(query: &str, is_literal: bool) -> Query<'_> {
    if is_literal { Query::Search(None, query.trim()) } else { parse(query) }
}

fn parse(query: &str) -> Query<'_> {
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
    use super::{Query, Scope, parse};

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
