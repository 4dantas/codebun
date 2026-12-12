
use std::time::Duration;

use gpui_kit::*;
use serde_json::{Value, json};

use super::commands::{RowAction, Row};
use crate::design::format::{basename, dirname};
use crate::design::fuzzy::{fold, rank};
use super::Palette;
use crate::design::i18n::pick;
use crate::screens::files::model::language;
use crate::screens::files::symbols::symbols;

const MAX_SHOWN_SYMBOLS: usize = 60;
const MAX_FALLBACK_FILES: usize = 20;

#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub name: String,
    container: String,
    pub path: String,
    pub line: u32,
}

#[derive(Default)]
pub struct Symbols {
    server: Option<(String, Vec<Found>)>,
    local: Option<Vec<Found>>,
    offline: bool,
    asking: Option<Task<()>>,
}

fn read_server(value: &Value) -> Option<Vec<Found>> {
    Some(
        value
            .as_array()?
            .iter()
            .filter_map(|item| {
                Some(Found {
                    name: item["name"].as_str()?.to_owned(),
                    container: item["container"].as_str().unwrap_or_default().to_owned(),
                    path: item["path"].as_str()?.to_owned(),
                    line: item["line"].as_u64().unwrap_or(0) as u32 + 1,
                })
            })
            .collect(),
    )
}

fn ranked<'a>(all: &'a [Found], text: &str) -> Vec<&'a Found> {
    if text.is_empty() {
        return all.iter().take(MAX_SHOWN_SYMBOLS).collect();
    }
    let mut found: Vec<(usize, &Found)> =
        all.iter().map(|item| (rank(text, &item.name, "", ""), item)).filter(|(score, _)| *score > 0).collect();
    found.sort_by_key(|(score, item)| (std::cmp::Reverse(*score), item.name.len()));
    found.into_iter().take(MAX_SHOWN_SYMBOLS).map(|(_, item)| item).collect()
}

impl Symbols {
    pub fn section(&self, text: &str, locale: &str) -> Option<Vec<Row>> {
        let server = self.server.as_ref().filter(|_| !text.is_empty() && !self.offline);
        let found: Vec<&Found> = match server {
            Some((asked, found)) => {
                found.iter().filter(|item| asked == text || fold(&item.name).contains(&fold(text))).take(MAX_SHOWN_SYMBOLS).collect()
            }
            None => ranked(self.local.as_deref().unwrap_or_default(), text),
        };
        let heading = match server {
            Some(_) => String::new(),
            None if self.offline => pick(locale, "Sem servidor de linguagem: símbolos dos arquivos abertos", "No language server: symbols of the open files").into(),
            None => pick(locale, "Nos arquivos abertos", "In the open files").into(),
        };
        let rows: Vec<Row> = found
            .into_iter()
            .map(|item| {
                let id = format!("symbol:{}:{}:{}", item.path, item.line, item.name);
                let mut row = Row::new(id, "Code2", item.name.clone(), RowAction::Open(item.path.clone(), Some(item.line)));
                row.hint = match item.container.is_empty() {
                    true => dirname(&item.path).into(),
                    false => item.container.clone(),
                };
                row.detail = format!("{}:{}", basename(&item.path), item.line);
                row.heading = heading.clone();
                row.mono = true;
                row
            })
            .collect();
        (!rows.is_empty()).then_some(rows)
    }
}

impl Palette {
    pub(super) fn ask_symbols(&mut self, text: String, cx: &mut Context<Self>) {
        if self.files.symbols.local.is_none() {
            self.read_local(cx);
        }
        if text.is_empty() {
            self.files.symbols.asking = None;
            return;
        }
        let model = self.model.clone();
        self.files.symbols.asking = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(150)).await;
            let input = json!({ "id": "lsp", "name": "symbols", "input": { "query": text } });
            let answer = cx.update(|cx| model.read(cx).call("plugin", input, cx));
            let found = answer.await.ok().and_then(|value| read_server(&value));
            let _ = this.update(cx, |this, cx| {
                this.files.symbols.offline = found.is_none();
                this.files.symbols.server = found.map(|found| (text, found));
                cx.notify();
            });
        }));
    }

    fn read_local(&mut self, cx: &mut Context<Self>) {
        self.files.symbols.local = Some(Vec::new());
        let root = self.model.read(cx).store.snapshot["conversation"]["workspace"]["folders"][0]["path"].as_str().unwrap_or_default().to_owned();
        let reads: Vec<(String, Task<Result<Value, String>>)> = self
            .files
            .recent
            .iter()
            .filter(|path| language(basename(path)).is_some())
            .take(MAX_FALLBACK_FILES)
            .map(|path| {
                let path = if path.starts_with('/') { path.clone() } else { format!("{root}/{path}") };
                let read = self.model.read(cx).call("fileRead", json!({ "path": path }), cx);
                (path, read)
            })
            .collect();
        cx.spawn(async move |this, cx| {
            let mut texts = Vec::new();
            for (path, read) in reads {
                if let Some(text) = read.await.ok().and_then(|disk| disk["text"].as_str().map(str::to_owned)) {
                    texts.push((path, text));
                }
            }
            let found = cx
                .background_executor()
                .spawn(async move {
                    texts
                        .into_iter()
                        .flat_map(|(path, text)| {
                            let language = language(basename(&path)).unwrap_or_default();
                            symbols(language, &text).into_iter().map(move |symbol| Found {
                                name: symbol.name,
                                container: String::new(),
                                path: path.clone(),
                                line: symbol.line,
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .await;
            let _ = this.update(cx, |this, cx| {
                this.files.symbols.local = Some(found);
                cx.notify();
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Symbols, read_server};

    #[test]
    fn servers_answer_and_the_open_files_stand_in() {
        let server = read_server(&json!([{ "name": "Total", "container": "billing", "path": "/w/a.ts", "line": 4 }])).unwrap();
        assert_eq!((server[0].line, server[0].path.as_str()), (5, "/w/a.ts"));
        assert!(read_server(&json!(null)).is_none());
        let local = read_server(&json!([{ "name": "subtotal", "path": "/w/b.ts", "line": 0 }, { "name": "other", "path": "/w/b.ts", "line": 1 }]));
        let mut symbols = Symbols { server: Some(("tot".into(), server)), local, ..Default::default() };
        let titles = |symbols: &Symbols, text| symbols.section(text, "en").unwrap_or_default().into_iter().map(|row| row.title).collect::<Vec<_>>();
        assert_eq!(titles(&symbols, "tot"), ["Total"]);
        assert!(titles(&symbols, "totx").is_empty());
        assert_eq!(titles(&symbols, ""), ["subtotal", "other"]);
        symbols.offline = true;
        assert_eq!(titles(&symbols, "tot"), ["subtotal"]);
        assert!(symbols.section("tot", "en").unwrap()[0].heading.starts_with("No language server"));
    }
}
