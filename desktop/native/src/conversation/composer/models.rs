use crate::design::kit;
use gpui_kit::base::actions::Cancel;
use gpui_kit::component::input::{InputEvent, InputState, MoveDown, MoveUp};
use gpui_kit::component::popover::Popover;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::{Composer, ComposerSnapshot, icon};
use crate::design::i18n::{effort_label, pick};
use crate::design::theme::Theme;

const EFFORT_TRACK_THICKNESS: Pixels = px(4.);
const TOGGLE_PADDING: Pixels = px(2.);

pub(super) struct ModelPanel {
    composer: WeakEntity<Composer>,
    pub(super) search: Entity<InputState>,
    placed: &'static str,
    hovered: Option<String>,
    active: Option<usize>,
    scroll: ScrollHandle,
    _subscriptions: [Subscription; 3],
}

fn hint(id: &'static str, glyph: &str, label: &'static str, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .child(icon(glyph, theme.icon.xs))
        .tooltip(crate::design::key_badge::plain_tooltip(label))
}

pub(super) fn matches(query: &str, fields: [&str; 3]) -> bool {
    let query = query.trim().to_lowercase();
    fields.iter().any(|field| field.to_lowercase().contains(&query))
}

impl ModelPanel {
    pub(super) fn new(composer: &Entity<Composer>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx));
        let _subscriptions = [
            cx.observe(composer, |_, _, cx| cx.notify()),
            cx.observe(&search, |_, _, cx| cx.notify()),
            cx.subscribe_in(&search, window, |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::Change => this.active = None,
                InputEvent::PressEnter { .. } => this.choose(window, cx),
                _ => {}
            }),
        ];
        Self {
            composer: composer.downgrade(),
            search,
            placed: "",
            hovered: None,
            active: None,
            scroll: ScrollHandle::new(),
            _subscriptions,
        }
    }

    fn reset(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.search.update(cx, |input, cx| input.set_value("", window, cx));
        self.hovered = None;
        self.active = None;
        cx.notify();
    }

    fn listed(&self, cx: &App) -> Vec<String> {
        let Some(composer) = self.composer.upgrade() else { return Vec::new() };
        let query = self.search.read(cx).value();
        composer
            .read(cx)
            .view
            .models
            .iter()
            .filter(|model| matches(&query, [&model.name, &model.id, &model.description]))
            .map(|model| model.id.clone())
            .collect()
    }

    fn step(&mut self, offset: isize, cx: &mut Context<Self>) {
        let listed = self.listed(cx);
        if listed.is_empty() {
            return;
        }
        let current = self.composer.upgrade().and_then(|composer| composer.read(cx).view.model_id.clone());
        let from = self.active.or_else(|| listed.iter().position(|id| Some(id) == current.as_ref()));
        let next = wrapped_row_after(from, offset, listed.len());
        self.active = Some(next);
        self.hovered = Some(listed[next].clone());
        self.scroll.scroll_to_item(next);
        cx.notify();
    }

    fn choose(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let typed = !self.search.read(cx).value().trim().is_empty();
        let Some(at) = self.active.or(typed.then_some(0)) else { return };
        let Some(id) = self.listed(cx).get(at).cloned() else { return };
        let current = self.composer.upgrade().and_then(|composer| composer.read(cx).view.model_id.clone());
        if current.as_ref() != Some(&id) {
            self.configure(json!({ "model": id }), window, cx);
        }
        window.dispatch_action(Box::new(Cancel), cx);
    }

    fn configure(&self, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        let _ = self.composer.update(cx, |composer, cx| composer.run("configure", input, window, cx));
    }
}

fn wrapped_row_after(from: Option<usize>, offset: isize, count: usize) -> usize {
    match from {
        Some(at) => (at as isize + offset).rem_euclid(count as isize) as usize,
        None if offset > 0 => 0,
        None => count - 1,
    }
}

impl Render for ModelPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let Some(composer) = self.composer.upgrade() else { return div() };
        let label = pick(&composer.read(cx).view.locale, "Buscar modelos", "Search models");
        if std::mem::replace(&mut self.placed, label) != label {
            self.search.update(cx, |input, cx| input.set_placeholder(label, window, cx));
        }
        let composer = composer.read(cx);
        let view = composer.view.clone();
        let (loading, error) = (composer.models_read.is_some(), composer.models_error.clone());
        let locale = view.locale.as_str();
        let query = self.search.read(cx).value();
        let note = |text: String| div().px(px(8.)).py(px(6.)).text_color(theme.subtle).child(text);
        let rows: Vec<_> = view
            .models
            .iter()
            .filter(|model| matches(&query, [&model.name, &model.id, &model.description]))
            .enumerate()
            .map(|(index, model)| {
                let current = view.model_id.as_ref() == Some(&model.id);
                let (id, hovered) = (model.id.clone(), model.id.clone());
                div()
                    .id(("model", index))
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(8.))
                    .h(theme.control.sm)
                    .px(px(8.))
                    .rounded(theme.radius_md)
                    .cursor_pointer()
                    .hover(|style| style.bg(theme.hover))
                    .when(self.active == Some(index), |row| row.bg(theme.hover))
                    .when(current, |row| row.bg(theme.chrome).border_l_2().border_color(theme.accent).pl(px(6.)))
                    .child(crate::design::art::engine_mark(&view.engine, theme.icon.sm.into(), &theme))
                    .child(div().flex_1().min_w_0().truncate().child(model.name.clone()))
                    .when(current, |row| row.child(kit::icon("Check", theme.icon.sm, theme.accent)))
                    .on_hover(cx.listener(move |this, on: &bool, _, cx| {
                        if *on {
                            this.hovered = Some(hovered.clone());
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if !current {
                            this.configure(json!({ "model": id }), window, cx);
                        }
                    }))
            })
            .collect();
        let empty = rows.is_empty().then(|| match (&error, loading || view.is_switching_engine) {
            (_, true) => note(pick(locale, "Carregando…", "Loading…").to_owned()).into_any_element(),
            (Some(error), _) => div()
                .id("models-retry")
                .px(px(8.))
                .py(px(6.))
                .cursor_pointer()
                .text_color(theme.error)
                .child(format!("{error} · {}", pick(locale, "tentar de novo", "try again")))
                .on_click(cx.listener(|this, _, _, cx| {
                    let _ = this.composer.update(cx, |composer, cx| composer.load_models(cx));
                }))
                .into_any_element(),
            _ => note(pick(locale, "Nenhum modelo encontrado", "No models found").to_owned()).into_any_element(),
        });
        let efforts = (view.efforts.len() >= 2).then(|| self.render_effort_slider(&view, &theme, cx));
        let ultracode = view.ultracode_offered.then(|| self.render_ultracode_toggle(&view, &theme, cx));
        let detail = self.render_hovered_model_description(&view, &theme);
        div()
            .w(px(300.))
            .flex()
            .flex_col()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.step(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.step(1, cx)))
            .child(
                div().pb(px(4.)).child(
                    kit::search_input(&self.search, &theme)
                        .aria_label(label),
                ),
            )
            .child(div().id("models").track_scroll(&self.scroll).max_h(px(240.)).overflow_y_scroll().flex().flex_col().children(rows).children(empty))
            .children(efforts)
            .children(ultracode)
            .children(detail)
    }
}

impl ModelPanel {
    fn render_effort_slider(&self, view: &ComposerSnapshot, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = view.locale.as_str();
        let last = view.efforts.len() - 1;
        let at = view.effort.as_ref().and_then(|effort| view.efforts.iter().position(|candidate| candidate == effort));
        let index = if view.ultracode { last } else { at.unwrap_or(0) };
        let strong = view.ultracode || index * 3 >= last * 2;
        let tone = if strong { theme.accent } else { theme.fg };
        let fraction = |step: usize| step as f32 / last as f32;
        let track_height = theme.control.xs;
        let track_top = (track_height - EFFORT_TRACK_THICKNESS) / 2.;
        let thumb_size = theme.icon.sm;
        let ticks = (0..=last).map(|step| {
            div()
                .absolute()
                .top(track_top)
                .left(relative(fraction(step)))
                .ml(-EFFORT_TRACK_THICKNESS / 2.)
                .size(EFFORT_TRACK_THICKNESS)
                .rounded_full()
                .bg(if step <= index { theme.on_accent.opacity(0.7) } else { theme.subtle.opacity(0.6) })
        });
        let targets = view.efforts.iter().enumerate().map(|(step, effort)| {
            let (effort, current) = (effort.clone(), step == index);
            div()
                .id(("effort", step))
                .absolute()
                .top_0()
                .h(track_height)
                .left(relative(fraction(step) - 0.5 / last as f32))
                .w(relative(1. / last as f32))
                .when(!view.ultracode, |target| target.cursor_pointer())
                .tooltip(crate::design::key_badge::plain_tooltip(effort_label(&effort, locale).to_owned()))
                .on_click(cx.listener(move |this, _, window, cx| {
                    if !current {
                        this.configure(json!({ "effort": effort }), window, cx);
                    }
                }))
        });
        let thumb = div()
            .absolute()
            .top((track_height - thumb_size) / 2.)
            .left(relative(fraction(index)))
            .ml(-thumb_size / 2.)
            .size(thumb_size)
            .rounded_full()
            .border_1()
            .border_color(theme.accent)
            .bg(theme.surface);
        let track = div()
            .relative()
            .h(track_height)
            .mx(thumb_size / 2.)
            .child(div().absolute().top(track_top).w_full().h(EFFORT_TRACK_THICKNESS).rounded(theme.radius_pill).bg(theme.raised))
            .child(div().absolute().top(track_top).w(relative(fraction(index))).h(EFFORT_TRACK_THICKNESS).rounded(theme.radius_pill).bg(theme.accent))
            .children(ticks)
            .child(thumb)
            .children(targets);
        let value = composer_effort_label(&view.efforts[index], locale, view.ultracode).to_owned();
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .px(px(8.))
            .pt(px(8.))
            .pb(px(6.))
            .when(view.ultracode, |section| section.opacity(0.6))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .child(div().text_color(theme.muted).child(pick(locale, "Esforço", "Effort")))
                    .child(div().text_color(tone).child(value)),
            )
            .child(track)
            .child(
                div()
                    .flex()
                    .justify_between()
                    .text_color(theme.subtle)
                    .child(hint("effort-faster", "Zap", pick(locale, "Mais rápido", "Faster"), theme))
                    .child(hint("effort-smarter", "Brain", pick(locale, "Mais inteligente", "Smarter"), theme)),
            )
    }

    fn render_ultracode_toggle(&self, view: &ComposerSnapshot, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = view.locale.as_str();
        let (on, next) = (view.ultracode, !view.ultracode);
        let switch_height = theme.icon.md;
        let thumb_size = switch_height - (TOGGLE_PADDING + px(1.)) * 2.;
        let switch = div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .w(theme.control.sm)
            .h(switch_height)
            .p(TOGGLE_PADDING)
            .rounded(theme.radius_pill)
            .border_1()
            .when(on, |switch| switch.justify_end().border_color(theme.accent).bg(theme.accent.opacity(0.2)))
            .when(!on, |switch| switch.border_color(theme.line_strong).bg(theme.raised))
            .child(div().size(thumb_size).rounded(theme.radius_pill).bg(if on { theme.accent } else { theme.subtle }));
        div().border_t_1().border_color(theme.line_subtle).p(px(8.)).child(
            div()
                .id("ultracode")
                .flex()
                .items_center()
                .gap(px(8.))
                .px(px(8.))
                .py(px(6.))
                .rounded(theme.radius)
                .border_1()
                .border_color(if on { theme.accent.opacity(0.4) } else { theme.line })
                .bg(if on { theme.accent.opacity(0.08) } else { theme.raised.opacity(0.5) })
                .cursor_pointer()
                .hover(|style| style.bg(theme.hover))
                .child(kit::icon("Zap", theme.icon.sm, if on { theme.accent } else { theme.subtle }))
                .child(div().flex_1().min_w_0().text_color(theme.fg).child("Ultra Code"))
                .tooltip({
                    let text = pick(
                        locale,
                        "Esforço máximo e raciocínio nativo, sem mudar o esforço salvo",
                        "Highest effort and native thinking, without changing the saved effort",
                    );
                    crate::design::key_badge::plain_tooltip(text)
                })
                .child(switch)
                .on_click(cx.listener(move |this, _, window, cx| this.configure(json!({ "ultracode": next }), window, cx))),
        )
    }

    fn render_hovered_model_description(&self, view: &ComposerSnapshot, theme: &Theme) -> Option<Div> {
        self
            .hovered
            .as_ref()
            .or(view.model_id.as_ref())
            .and_then(|id| view.models.iter().find(|model| &model.id == id))
            .filter(|model| !model.description.is_empty())
            .map(|model| {
                div()
                    .border_t_1()
                    .border_color(theme.line_subtle)
                    .px(px(8.))
                    .py(px(6.))
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .child(model.description.clone())
            })
    }
}

impl Composer {
    pub(super) fn model_picker(&mut self, chip: super::Chip, window: &mut Window, cx: &mut Context<Self>) -> Popover {
        let picker = cx.entity();
        let panel = self.model_panel.get_or_insert_with(|| cx.new(|cx| ModelPanel::new(&picker, window, cx))).clone();
        let focus = panel.read(cx).search.focus_handle(cx);
        let opened = panel.clone();
        Popover::new("composer-models")
            .anchor(Anchor::BottomLeft)
            .trigger(chip)
            .track_focus(&focus)
            .content(move |_, _, _| panel.clone())
            .on_open_change(move |open, window, cx| {
                let open = *open;
                if open {
                    opened.update(cx, |panel, cx| panel.reset(window, cx));
                }
                picker.update(cx, |this, cx| {
                    this.models_open = open;
                    if open {
                        this.load_models(cx);
                    }
                });
            })
    }
}

fn composer_effort_label<'a>(effort: &'a str, locale: &str, is_ultracode: bool) -> &'a str {
    if is_ultracode { "Ultra Code" } else { effort_label(effort, locale) }
}

#[cfg(test)]
mod tests {
    use super::{composer_effort_label, matches, wrapped_row_after};

    #[test]
    fn composer_effort_uses_the_interface_language() {
        assert_eq!(composer_effort_label("medium", "pt", false), "Médio");
        assert_eq!(composer_effort_label("medium", "en", false), "medium");
        assert_eq!(composer_effort_label("custom", "pt", false), "custom");
        assert_eq!(composer_effort_label("max", "pt", true), "Ultra Code");
    }

    #[test]
    fn the_arrows_wrap_around_the_models() {
        assert_eq!((wrapped_row_after(None, 1, 3), wrapped_row_after(None, -1, 3)), (0, 2));
        assert_eq!((wrapped_row_after(Some(2), 1, 3), wrapped_row_after(Some(0), -1, 3)), (0, 2));
    }

    #[test]
    fn search_reads_name_id_and_description() {
        assert!(matches(" opu ", ["Opus", "x", ""]) && matches("", ["a", "b", "c"]));
        assert!(matches("fast", ["Haiku", "h", "The Fast one"]) && !matches("gpt", ["Opus", "opus", ""]));
    }
}
