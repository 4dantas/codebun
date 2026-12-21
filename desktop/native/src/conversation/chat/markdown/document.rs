pub(super) mod editing;

use editing::{ActiveField, EditableBlocks};
use gpui_kit::component::input::EditorState;
use gpui_kit::prelude::FluentBuilder as _;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

use gpui_kit::base::text::{MarkdownExtensions, RenderedText, TextView, TextViewState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::*;

use super::{external_url, framed_extensions, frames::Host, parse_file_link, scan::Scan, style};
use crate::design::i18n::pick;
use crate::design::theme::Theme;
use crate::design::symbols::symbols;
use crate::host::model::Model;

const PAGE_PADDING: Pixels = px(22.);

pub(crate) struct MarkdownDocument {
    body: Entity<TextViewState>,
    host: Host,
    extensions: MarkdownExtensions,
    inline_extensions: MarkdownExtensions,
    editor: Entity<EditorState>,
    active: Option<ActiveField>,
    pressed: Option<(SharedString, Point<Pixels>)>,
    scan: Scan,
    focus: FocusHandle,
}

impl MarkdownDocument {
    pub(crate) fn open(path: &str, editor: Entity<EditorState>, model: &Entity<Model>, cx: &mut App) -> Entity<Self> {
        let text = editor.read(cx).value();
        let body = cx.new(|cx| TextViewState::markdown(&text, cx));
        cx.new(|cx| {
            let host = Host {
                view: body.entity_id(),
                model: Some(model.downgrade()),
                document: Some(Navigation {
                    folder: Path::new(path).parent().unwrap_or(Path::new("")).into(),
                    body: body.downgrade(),
                    document: cx.weak_entity(),
                }),
            };
            Self {
                body,
                extensions: framed_extensions(host.clone()).plugin(EditableBlocks(cx.weak_entity())),
                inline_extensions: super::plain_extensions().clone().plugin(super::formula::InlineFormula),
                host,
                editor,
                active: None,
                pressed: None,
                scan: Scan::new(&text),
                focus: cx.focus_handle(),
            }
        })
    }

    pub(crate) fn contents_button(&self, cx: &App) -> AnyElement {
        let locale = self.host.locale(cx);
        let label = pick(locale, "Sumário", "Table of contents");
        let body = self.body.clone();
        let button = super::frames::frame_button("markdown-contents".into(), "List", label, cx);
        button.dropdown_menu(move |mut menu, _, cx| {
            let headings = headings(&body.read(cx).rendered_text());
            if headings.is_empty() {
                return menu.label(pick(locale, "Nenhum título disponível", "No headings available"));
            }
            menu = menu.scrollable(true).label(label);
            for heading in headings {
                let body = body.clone();
                let title = format!("{}{}", "    ".repeat(heading.depth), heading.title);
                menu = menu.item(PopupMenuItem::new(title).on_click(move |_, _, cx| {
                    reveal(&body, heading.range.clone(), cx);
                }));
            }
            menu
        }).into_any_element()
    }

    pub(crate) fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        if self.has_pending_edit(text) {
            return;
        }
        self.active = None;
        if self.scan.text == text {
            return;
        }
        self.scan.update(text);
        self.body.update(cx, |body, cx| body.set_text(text, cx));
        cx.notify();
    }
}

impl Render for MarkdownDocument {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let document = cx.weak_entity();
        let article = self.host.linked_view(TextView::new(&self.body))
            .style(style::document(theme, window.rem_size(), self.scan.ordered))
            .markdown_extensions(self.extensions.clone())
            .when(self.editor.read(cx).is_editable(), |view| view.on_task_toggle(move |task, window, cx| {
                let _ = document.update(cx, |this, cx| this.toggle_task(task.marker_range(), task.checked(), window, cx));
            }))
            .scrollable(true);
        div()
            .track_focus(&self.focus)
            .size_full()
            .min_w_0()
            .max_w(Theme::read_width_for(theme.read_width, window.viewport_size().width))
            .mx_auto()
            .px(PAGE_PADDING)
            .py(px(16.))
            .font(theme.prose_font())
            .text_size(theme.text_md.size)
            .line_height(theme.text_md.size * 1.6)
            .map(|page| if self.scan.text.trim().is_empty() {
                page.child(self.empty_field(window, cx))
            } else {
                page.child(article)
            })
    }
}

#[derive(Clone)]
pub(super) struct Navigation {
    pub folder: Arc<Path>,
    body: WeakEntity<TextViewState>,
    pub(super) document: WeakEntity<MarkdownDocument>,
}

impl Navigation {
    pub(super) fn reveal_anchor(&self, anchor: &str, cx: &mut App) {
        let Some(body) = self.body.upgrade() else { return };
        let Some(anchor) = crate::conversation::chat::links::decode(anchor) else { return };
        let rendered = body.read(cx).rendered_text();
        if let Some(heading) = headings(&rendered).into_iter().find(|heading| heading.anchor == anchor) {
            reveal(&body, heading.range, cx);
        }
    }
}

fn reveal(body: &Entity<TextViewState>, range: Range<usize>, cx: &mut App) {
    body.update(cx, |body, cx| {
        if body.reveal_range(range, cx).is_ok() {
            body.list_state().scroll_to_end();
        }
    });
}

struct Heading {
    title: String,
    depth: usize,
    range: Range<usize>,
    anchor: String,
}

fn headings(rendered: &RenderedText) -> Vec<Heading> {
    let source = rendered.source();
    let mut anchors = std::collections::HashSet::new();
    let mut lines = source.split_inclusive('\n').enumerate();
    let mut offset = 0;
    let mut headings = Vec::new();
    for section in symbols("markdown", source) {
        for (index, line) in lines.by_ref() {
            let start = offset;
            offset += line.len();
            if index + 1 != section.line as usize { continue }
            if let Some(range) = rendered.range_for_source(start..offset) {
                let title = rendered.as_str()[range.clone()].trim().to_owned();
                let anchor = heading_anchor(&title, &mut anchors);
                headings.push(Heading { title, depth: section.depth, range, anchor });
            }
            break;
        }
    }
    headings
}

fn heading_anchor(title: &str, used: &mut std::collections::HashSet<String>) -> String {
    let base: String = title.to_lowercase().chars()
        .filter(|letter| letter.is_alphanumeric() || "-_ ".contains(*letter))
        .map(|letter| if letter == ' ' { '-' } else { letter })
        .collect();
    let mut anchor = base.clone();
    let mut suffix = 1;
    while !used.insert(anchor.clone()) {
        anchor = format!("{base}-{suffix}");
        suffix += 1;
    }
    anchor
}

pub(super) fn link_target(folder: &Path, url: &str) -> Option<String> {
    if external_url(url) || url.starts_with('#') {
        return Some(url.to_owned());
    }
    let file = parse_file_link(url)?;
    let path = folder.join(file.path);
    let mut target = path.to_str()?.replace('%', "%25").replace('#', "%23");
    if let Some(line) = file.line {
        target.push_str(&format!("#L{line}"));
    }
    Some(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn the_outline_targets_rendered_titles_and_skips_code() {
        super::super::tests::run_headless(async |cx| {
            let source = "# Voice\n\n```mermaid\n# Not a heading\n```\n\n## **Calls**\n\n## Calls";
            let sections = cx.update(|cx| {
                let body = cx.new(|cx| TextViewState::markdown(source, cx));
                headings(&body.read(cx).rendered_text())
            });
            let titles = sections.iter().map(|entry| (entry.title.as_str(), entry.depth, entry.anchor.as_str())).collect::<Vec<_>>();
            assert_eq!(titles, [("Voice", 0, "voice"), ("Calls", 1, "calls"), ("Calls", 1, "calls-1")]);
            assert!(sections[1].range.end < sections[2].range.start);
            Ok(())
        });
    }

    #[test]
    fn section_links_keep_unicode_and_distinguish_repeated_titles() {
        let mut used = std::collections::HashSet::new();
        assert_eq!(heading_anchor("Gravação e ligação!", &mut used), "gravação-e-ligação");
        assert_eq!(heading_anchor("Calls", &mut used), "calls");
        assert_eq!(heading_anchor("Calls", &mut used), "calls-1");
        assert_eq!(heading_anchor("Calls-1", &mut used), "calls-1-1");
        assert_eq!(heading_anchor("Calls", &mut used), "calls-2");
    }

    #[test]
    fn local_targets_use_the_documents_folder_and_preserve_line_numbers() {
        let folder = Path::new("project/docs");
        let target = link_target(folder, "voice%20flow.mmd#L12").unwrap();
        let link = parse_file_link(&target).unwrap();
        assert_eq!(Path::new(&link.path), folder.join("voice flow.mmd"));
        assert_eq!(link.line, Some(12));
        assert_eq!(link_target(folder, "#calls").as_deref(), Some("#calls"));
        let image = link_target(folder, "images/flow%23one.png").unwrap();
        let file = parse_file_link(&image).unwrap();
        assert_eq!(Path::new(&file.path), folder.join("images/flow#one.png"));
        let url = "https://example.com/diagram#voice";
        assert_eq!(link_target(folder, url).as_deref(), Some(url));
        for rejected in ["javascript:alert(1)", "//outside/path", "data:text/plain,abc"] {
            assert_eq!(link_target(folder, rejected), None);
        }
    }
}
