use crate::design::WindowScope;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{InputEvent, InputState, MoveDown, MoveUp};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
pub use crate::design::symbols::{Kind, MAX_PARSED_BYTES, Symbol, symbols};

use super::editor::FileTab;
use super::text;
use super::ui::{frame, selection_marker};
use crate::design::kit;
use crate::design::theme::Theme;

pub fn matching(symbols: &[Symbol], query: &str) -> Vec<Symbol> {
    let query = query.trim().to_lowercase();
    symbols.iter().filter(|symbol| symbol.name.to_lowercase().contains(&query)).cloned().collect()
}

fn kind_label(kind: Kind, ui_locale: &'static str) -> &'static str {
    match kind {
        Kind::Type => text::kind_type(ui_locale),
        Kind::Function => text::kind_function(ui_locale),
        Kind::Method => text::kind_method(ui_locale),
        Kind::Property => crate::design::i18n::pick(ui_locale, "Propriedade", "Property"),
        Kind::Module => text::kind_module(ui_locale),
        Kind::Section => text::kind_section(ui_locale),
    }
}

pub fn row(id: impl Into<ElementId>, symbol: &Symbol, ui_locale: &'static str, theme: &Theme) -> Stateful<Div> {
    let icon = match symbol.kind { Kind::Section => "Hash", Kind::Property => "List", Kind::Type => "FileCode", _ => "Code2" };
    div()
        .id(id)
        .role(Role::Button)
        .aria_label(format!("{} {} {}", kind_label(symbol.kind, ui_locale), symbol.name, symbol.line))
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(8.))
        .h(theme.control.sm)
        .pr(px(8.))
        .relative()
        .rounded(theme.radius_md)
        .cursor_pointer()
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .hover(|style| style.bg(theme.hover))
        .active(|style| style.bg(theme.active))
        .child(kit::icon(icon, theme.icon.sm, if symbol.kind == Kind::Type { theme.accent } else { theme.subtle }))
        .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(symbol.name.clone()))
        .child(
            div()
                .flex_shrink_0()
                .font_family(theme.mono.clone())
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .text_color(theme.subtle)
                .child(symbol.line.to_string()),
        )
}

struct GoToSymbol {
    tab: Entity<FileTab>,
    input: Entity<InputState>,
    selected: usize,
    ui_locale: &'static str,
    scroll: ScrollHandle,
    _subscription: Subscription,
}

impl GoToSymbol {
    fn results(&self, cx: &App) -> Vec<Symbol> {
        matching(&self.tab.read(cx).symbols, &self.input.read(cx).value())
    }

    fn choose(&mut self, symbol: Symbol, window: &mut Window, cx: &mut Context<Self>) {
        window.close_dialog(cx);
        self.tab.update(cx, |tab, cx| {
            tab.go_to(symbol.line, symbol.column, window, cx);
            tab.focus(window, cx);
        });
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        let count = self.results(cx).len() as isize;
        if count > 0 {
            self.selected = (self.selected as isize + by).rem_euclid(count) as usize;
            self.scroll.scroll_to_item(self.selected);
            cx.notify();
        }
    }
}

impl Render for GoToSymbol {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let results = self.results(cx);
        let active = self.selected.min(results.len().saturating_sub(1));
        let empty = results.is_empty().then(|| {
            if self.input.read(cx).value().trim().is_empty() { text::symbols_empty(self.ui_locale) } else { text::symbols_no_match(self.ui_locale) }
        });
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.step(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.step(1, cx)))
            .child(kit::search_input(&self.input, &theme))
            .child(div().id("symbol-results").flex().flex_col().max_h(px(256.)).overflow_y_scroll().track_scroll(&self.scroll).children(
                results.into_iter().enumerate().map(|(index, symbol)| {
                    row(("symbol-result", index), &symbol, self.ui_locale, &theme)
                        .pl(px(8.))
                        .when(index == active, |this| this.bg(theme.chrome).child(selection_marker(&theme)))
                        .on_click(cx.listener(move |this, _, window, cx| this.choose(symbol.clone(), window, cx)))
                }),
            ))
            .when_some(empty, |this, message| this.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(message)))
    }
}

pub fn go_to_symbol(tab: Entity<FileTab>, ui_locale: &'static str, window: &mut Window, cx: &mut App) {
    go_to_symbol_at(tab, None, ui_locale, WindowScope { window, cx });
}

pub fn go_to_symbol_at(
    tab: Entity<FileTab>,
    at: Option<u32>,
    ui_locale: &'static str,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    let selected = tab.read(cx).symbols.iter().position(|symbol| Some(symbol.line) == at).unwrap_or(0);
    let input = cx.new(|cx| InputState::new(window, cx).placeholder(text::symbols_filter(ui_locale)));
    let view = cx.new(|cx| {
        let subscription = cx.subscribe_in(&input, window, |this: &mut GoToSymbol, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                this.selected = 0;
                cx.notify();
            }
            InputEvent::PressEnter { .. } => {
                let results = this.results(cx);
                if let Some(symbol) = results.get(this.selected.min(results.len().saturating_sub(1))).cloned() {
                    this.choose(symbol, window, cx);
                }
            }
            _ => {}
        });
        let scroll = ScrollHandle::new();
        scroll.scroll_to_item(selected);
        GoToSymbol { tab, input: input.clone(), selected, ui_locale, scroll, _subscription: subscription }
    });
    let theme = Theme::global(cx).clone();
    window.open_dialog(cx, move |dialog, window, cx| {
        let focus = input.focus_handle(cx);
        window.defer(cx, move |window, cx| focus.focus(window, cx));
        frame(dialog, text::symbols_jump(ui_locale), 440., &theme).child(view.clone())
    });
}

#[cfg(test)]
mod tests {
    use super::{Kind, matching, symbols};

    fn symbol_positions(language: &str, text: &str) -> Vec<(String, Kind, u32, usize)> {
        symbols(language, text).into_iter().map(|symbol| (symbol.name, symbol.kind, symbol.line, symbol.depth)).collect()
    }

    #[test]
    fn declarations_by_language() {
        let typescript = "class A {\n  run() {}\n}\nconst go = () => 1;\nconst n = 2;\nexport function f() {}\n";
        assert_eq!(
            symbol_positions("typescript", typescript),
            [("A".into(), Kind::Type, 1, 0), ("run".into(), Kind::Method, 2, 1), ("go".into(), Kind::Function, 4, 0), ("f".into(), Kind::Function, 6, 0)]
        );
        let rust = "struct S;\nimpl S {\n    fn new() {}\n}\nmod m {}\n";
        assert_eq!(
            symbol_positions("rust", rust),
            [("S".into(), Kind::Type, 1, 0), ("S".into(), Kind::Type, 2, 0), ("new".into(), Kind::Method, 3, 1), ("m".into(), Kind::Module, 5, 0)]
        );
        assert_eq!(
            symbol_positions("markdown", "# One\n\n## Two ##\n\n# Three\n"),
            [("One".into(), Kind::Section, 1, 0), ("Two".into(), Kind::Section, 3, 1), ("Three".into(), Kind::Section, 5, 0)]
        );
        assert!(symbols("nope", "x").is_empty());
        let found = symbols("rust", "fn Alpha() {}\nfn beta() {}\n");
        assert_eq!(matching(&found, "alp").len(), 1);
        assert_eq!(found[1].column, 4);
    }
}
