use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::switch::Switch;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use super::prefs::{CODE_SIZE_RANGE, Prefs, UI_SIZE_RANGE};
use super::ui;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::host::store::Store;
use crate::shell::text_at;
use crate::design::theme::{Theme, ThemeDefinition};

const SESSION_AUTO_ARCHIVE_DAY_CHOICES: [u64; 5] = [0, 7, 14, 30, 90];
const DEFAULT_THEME: &str = "codebun";
const THEME_CARD_WIDTH_IN_EMS: f32 = 12.;

struct ThemeSelection {
    scope: SharedString,
    selected_theme_id: String,
    global_theme_id: String,
    workspace_theme_id: Option<String>,
    workspace_name: SharedString,
    is_welcome: bool,
    has_more_themes: bool,
    cards: Vec<ThemeDefinition>,
}

#[derive(serde::Deserialize)]
struct PromptStatistics {
    accepted: u64,
    evaluated: u64,
    saved: u64,
}

impl PromptStatistics {
    fn description(&self, locale: &str) -> Option<SharedString> {
        if self.evaluated == 0 { return None; }
        let (accepted, evaluated, saved) = (self.accepted, self.evaluated, self.saved);
        let rate = 100 * accepted / evaluated;
        Some(if locale == "es" {
            format!("En este proyecto se conservaron {accepted} de las últimas {evaluated} sugerencias completas ({rate}%). Se ahorraron {saved} caracteres con Tab.")
        } else if locale == "fr" {
            format!("Dans ce projet, {accepted} suggestions récentes sur {evaluated} ont été conservées intégralement ({rate} %). Tab a économisé {saved} caractères.")
        } else if locale == "pt" {
            format!("Neste projeto, {accepted} de {evaluated} sugestões recentes mantidas por inteiro ({rate}%). {saved} caracteres poupados com Tab.")
        } else {
            format!("{accepted} of {evaluated} recent suggestions kept in full in this project ({rate}%). {saved} characters saved with Tab.")
        }.into())
    }
}

pub struct Appearance {
    model: Entity<Model>,
    prefs: Prefs,
    prompt_statistics: Option<PromptStatistics>,
    scheme_filter: SharedString,
    chosen_scope: Option<SharedString>,
    ui_custom_input: Entity<InputState>,
    code_custom_input: Entity<InputState>,
    _subscriptions: [Subscription; 4],
}

impl Appearance {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let prefs = Prefs::load();
        let locale = model.read(cx).store.locale().to_owned();
        let mut field = |value: &str, example: &str, cx: &mut Context<Self>| {
            let placeholder = pick(&locale, "Ex.: ", "E.g. ").to_owned() + example;
            let value = value.to_owned();
            cx.new(|cx| {
                let mut state = InputState::new(window, cx).placeholder(placeholder);
                state.set_value(value, window, cx);
                state
            })
        };
        let ui_custom_input = field(&prefs.ui_custom_font_family, "Inter", cx);
        let code_custom_input = field(&prefs.code_custom_font_family, "JetBrains Mono", cx);
        let _subscriptions = [
            ui::redraw(&model, cx),
            cx.observe_global::<Theme>(|this, cx| {
                let stored = Prefs::load();
                if stored.ui_size != this.prefs.ui_size || stored.code_size != this.prefs.code_size {
                    this.prefs.ui_size = stored.ui_size;
                    this.prefs.code_size = stored.code_size;
                    cx.notify();
                }
            }),
            cx.subscribe(&ui_custom_input, |this, input, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let value = input.read(cx).value().to_string();
                    this.edit_prefs(|prefs| prefs.ui_custom_font_family = value, cx);
                }
            }),
            cx.subscribe(&code_custom_input, |this, input, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let value = input.read(cx).value().to_string();
                    this.edit_prefs(|prefs| prefs.code_custom_font_family = value, cx);
                }
            }),
        ];
        let statistics = model.read(cx).call("promptStatistics", serde_json::Value::Null, cx);
        cx.spawn(async move |this, cx| {
            if let Ok(reply) = statistics.await {
                let _ = this.update(cx, |this, cx| {
                    this.prompt_statistics = serde_json::from_value(reply).ok();
                    cx.notify();
                });
            }
        }).detach();
        Self { model, prefs, prompt_statistics: None, scheme_filter: "all".into(), chosen_scope: None, ui_custom_input, code_custom_input, _subscriptions }
    }

    fn edit_prefs(&mut self, edit: impl FnOnce(&mut Prefs), cx: &mut Context<Self>) {
        let before = self.prefs.clone();
        edit(&mut self.prefs);
        if self.prefs == before {
            return;
        }
        self.prefs.save();
        let fonts = self.prefs.appearance_preferences();
        self.model.update(cx, |model, cx| model.set_appearance(fonts, cx));
        cx.notify();
    }

    fn reset(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Prefs { show_reasoning, shows_prompt_suggestions, .. } = self.prefs;
        self.edit_prefs(|prefs| *prefs = Prefs { show_reasoning, shows_prompt_suggestions, ..Prefs::default() }, cx);
        for input in [&self.ui_custom_input, &self.code_custom_input] {
            input.update(cx, |state, cx| state.set_value("", window, cx));
        }
        if self.model.read(cx).store.snapshot.pointer("/themes/workspace").is_some() {
            ui::run(&self.model, "setTheme", json!({"id": null, "scope": "workspace"}), window, cx);
        }
        ui::run(&self.model, "setTheme", json!({"id": DEFAULT_THEME, "scope": "global"}), window, cx);
    }

    fn theme_section(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let selection = self.theme_selection(cx);
        let toolbar = self.theme_toolbar(&selection.scope, selection.is_welcome, selection.has_more_themes, locale, cx);
        let notice = self.workspace_theme_notice(&selection, locale, &theme, cx);
        let grid = self.theme_grid(selection, locale, &theme, cx);

        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .px(px(16.))
            .py(px(12.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(toolbar)
            .children(notice)
            .child(grid)
    }

    fn theme_selection(&self, cx: &App) -> ThemeSelection {
        let model = self.model.read(cx);
        let store = &model.store;
        let read_theme_id = |pointer: &str| store.snapshot.pointer(pointer).and_then(|field| field.as_str()).map(str::to_owned);
        let is_welcome = store.snapshot["welcome"].as_bool().unwrap_or(false);
        let active_theme_id = read_theme_id("/themes/active").unwrap_or_else(|| DEFAULT_THEME.into());
        let global_theme_id = read_theme_id("/themes/global").unwrap_or_else(|| active_theme_id.clone());
        let workspace_theme_id = read_theme_id("/themes/workspace");
        let installed_theme_ids: Vec<&str> = store.snapshot.pointer("/themes/installed")
            .and_then(|field| field.as_array())
            .into_iter()
            .flatten()
            .filter_map(|field| field.as_str())
            .collect();
        let scope: SharedString = match &self.chosen_scope {
            _ if is_welcome => "global".into(),
            Some(scope) => scope.clone(),
            None if workspace_theme_id.is_some() => "workspace".into(),
            None => "global".into(),
        };
        let selected_theme_id = workspace_theme_id.clone().filter(|_| scope == "workspace").unwrap_or_else(|| global_theme_id.clone());
        let all_themes = model.themes();
        let is_installed = |card: &ThemeDefinition| installed_theme_ids.contains(&card.id());
        let cards = all_themes.iter().filter(|card| {
            card.builtin() || is_installed(card) || card.id() == active_theme_id || card.id() == global_theme_id
                || workspace_theme_id.as_deref() == Some(card.id())
        }).filter(|card| {
            self.scheme_filter == "all" || (self.scheme_filter == "dark") == card.is_dark()
        }).cloned().collect();
        ThemeSelection {
            scope,
            selected_theme_id,
            global_theme_id,
            workspace_theme_id,
            workspace_name: text_at(store, "/conversation/workspace/name"),
            is_welcome,
            has_more_themes: all_themes.iter().any(|card| !card.builtin() && !is_installed(card)),
            cards,
        }
    }

    fn workspace_theme_notice(
        &self,
        selection: &ThemeSelection,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if selection.is_welcome {
            return None;
        }
        let (template, theme_id, can_clear_workspace_theme) = match (selection.scope.as_ref(), &selection.workspace_theme_id) {
            ("workspace", Some(theme_id)) => (pick(locale, "Tema exclusivo de {workspace}: {name}.", "Project theme for {workspace}: {name}."), theme_id, true),
            ("workspace", None) => (pick(locale, "Usando o tema global ({name}). Escolha um tema abaixo para fixar só em {workspace}.", "Inheriting global theme ({name}). Pick a theme below to pin it only to {workspace}."), &selection.global_theme_id, false),
            (_, Some(theme_id)) => (pick(locale, "{workspace} está usando o tema exclusivo {name}.", "{workspace} is using its own theme ({name})."), theme_id, true),
            _ => return None,
        };
        let theme_name = self.model.read(cx).themes().iter().find(|candidate| candidate.id() == theme_id)
            .map_or_else(|| theme_id.clone(), |definition| definition.name().to_owned());
        let text = template.replace("{workspace}", &selection.workspace_name).replace("{name}", &theme_name);
        Some(
            div().flex().flex_wrap().items_center().gap(px(8.)).px(px(12.)).py(px(8.)).rounded(theme.radius)
                .border_1().border_color(theme.line_subtle).bg(theme.raised)
                .text_size(theme.text_xs.size).text_color(theme.muted)
                .child(div().flex_1().min_w_0().child(text))
                .when(can_clear_workspace_theme, |notice| notice.child(
                    ui::button("theme-use-global", pick(locale, "Usar tema global", "Use global theme"))
                        .on_click(cx.listener(|view, _, window, cx| {
                            ui::run(&view.model, "setTheme", json!({"id": null, "scope": "workspace"}), window, cx)
                        })),
                )),
        )
    }

    fn theme_grid(&self, selection: ThemeSelection, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div().flex().flex_wrap().gap(px(8.)).children(selection.cards.into_iter().enumerate().map(|(index, card)| {
            let is_selected = card.id() == selection.selected_theme_id;
            let label = if card.id() == DEFAULT_THEME {
                pick(locale, "padrão", "default")
            } else if card.is_dark() {
                pick(locale, "Escuro", "Dark")
            } else {
                pick(locale, "Claro", "Light")
            };
            let (theme_id, scope) = (card.id().to_owned(), selection.scope.clone());
            let button = theme_card(&card, is_selected, label, theme).id(("theme-card", index));
            kit::focusable_choice(button, card.name().to_owned(), is_selected, theme)
                .on_click(cx.listener(move |view, _, window, cx| {
                    ui::run(&view.model, "setTheme", json!({"id": theme_id, "scope": scope.as_ref()}), window, cx);
                }))
        }))
    }

    fn theme_toolbar(&self, scope: &SharedString, welcome: bool, has_more_themes: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let option = |value: &str, portuguese, english| (SharedString::from(value.to_owned()), SharedString::from(pick(locale, portuguese, english)));
        let mut bar = div().flex().flex_wrap().items_center().gap(px(8.))
            .child(div().flex_1().min_w(px(80.)).font_weight(FontWeight::MEDIUM).child(pick(locale, "Tema", "Theme")));
        if !welcome {
            bar = bar.child(ui::segmented("theme-scope", vec![option("global", "Global", "Global"), option("workspace", "Este projeto", "This project")], scope,
                ui::pick_handler(|this: &mut Self, value, _, cx| { this.chosen_scope = Some(value); cx.notify(); }), cx));
        }
        if has_more_themes {
            bar = bar.child(ui::icon_action(
                "theme-browse",
                "LayoutGrid",
                pick(locale, "Mais temas em Extensões", "More themes in Extensions"),
                false,
                &theme,
                cx.listener(|this, _, _, cx| this.model.update(cx, |model, cx| model.navigate("plugins", cx))),
            ));
        }
        bar = bar.child(ui::segmented("theme-scheme", vec![option("all", "Todos", "All"), option("dark", "Escuro", "Dark"), option("light", "Claro", "Light")], &self.scheme_filter,
            ui::pick_handler(|this: &mut Self, value, _, cx| { this.scheme_filter = value; cx.notify(); }), cx));
        bar
    }

    fn font_picker(&self, code: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let (id, brand) = if code { ("code-font", "DM Mono") } else { ("ui-font", "DM Sans") };
        let value = if code { self.prefs.code_font.clone() } else { self.prefs.ui_font.clone() };
        let options = vec![
            ("brand".into(), format!("{brand} · {}", pick(locale, "padrão", "default")).into()),
            ("system".into(), pick(locale, "Do sistema", "System").into()),
            ("custom".into(), pick(locale, "Personalizada…", "Custom…").into()),
        ];
        let on_pick = ui::pick_handler(move |this: &mut Self, value: SharedString, _, cx| {
            this.edit_prefs(|prefs| *(if code { &mut prefs.code_font } else { &mut prefs.ui_font }) = value.to_string(), cx);
        });
        let input = if code { &self.code_custom_input } else { &self.ui_custom_input };
        div().w(px(224.)).flex().flex_col().gap(px(4.))
            .child(ui::select(id, options, &value, false, on_pick, cx))
            .when(value == "custom", |column| column.child(Input::new(input)))
    }

    fn size_stepper(&self, code: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let (id, value, range) = if code { ("code-size", self.prefs.code_size, CODE_SIZE_RANGE) } else { ("ui-size", self.prefs.ui_size, UI_SIZE_RANGE) };
        let muted = Theme::global(cx).subtle;
        let on_change: ui::Change<Self> = std::rc::Rc::new(move |this: &mut Self, next, _, cx| {
            this.edit_prefs(|prefs| *(if code { &mut prefs.code_size } else { &mut prefs.ui_size }) = next, cx);
        });
        div().flex().items_center().gap(px(8.)).child(ui::stepper(id, value, range, locale, on_change, cx)).child(div().text_color(muted).child("px"))
    }
}

fn theme_card(card: &ThemeDefinition, selected: bool, label: &'static str, current: &Theme) -> Div {
    let paint = card.preview(current);
    let bar = |width: f32, color: Hsla| div().h(px(4.)).w(px(width)).rounded_full().bg(color);
    let top = div().h(px(10.)).flex_shrink_0().flex().items_center().gap(px(4.)).px(px(6.)).bg(paint.surface).border_b_1().border_color(paint.line_subtle)
        .child(bar(4., paint.muted)).child(bar(4., paint.subtle)).child(div().flex_1()).child(bar(12., paint.accent));
    let side = div().w(px(16.)).flex().flex_col().gap(px(4.)).p(px(4.)).bg(paint.raised)
        .child(bar(8., paint.fg)).child(bar(8., paint.muted)).child(bar(8., paint.subtle));
    let code = div().flex_1().flex().flex_col().justify_center().gap(px(4.)).px(px(8.)).bg(paint.surface)
        .child(div().flex().gap(px(4.)).child(bar(16., paint.syntax_color("keyword", paint.reasoning))).child(bar(28., paint.fg)))
        .child(div().flex().gap(px(4.)).child(bar(24., paint.syntax_color("string", paint.success))).child(bar(20., paint.syntax_color("type", paint.info))))
        .child(div().flex().justify_between().child(bar(32., paint.syntax_color("comment", paint.muted).opacity(0.75))).child(bar(16., paint.accent)));
    let preview = div().w_full().h(px(56.)).flex().flex_col().overflow_hidden().rounded(current.radius).border_1().border_color(paint.line).bg(paint.app)
        .child(top)
        .child(div().flex_1().min_h_0().flex().child(side).child(code));
    div()
        .flex()
        .flex_col()
        .w(current.font_size * THEME_CARD_WIDTH_IN_EMS)
        .flex_shrink_0()
        .p(px(8.))
        .rounded(current.radius_xl)
        .border_1()
        .map(|this| match selected {
            true => this.border_color(current.accent).bg(current.chrome),
            false => this.border_color(current.line).bg(current.surface),
        })
        .child(preview)
        .child(div().mt(px(6.)).px(px(2.)).text_size(current.text_sm.size).font_weight(FontWeight::MEDIUM).child(card.name().to_owned()))
        .child(div().mt(px(2.)).flex().items_center().gap(px(6.)).px(px(2.))
            .child(div().flex_1().font_family(current.mono.clone()).text_size(current.text_xs.size).text_color(current.subtle).child(label))
            .when(selected, |row| row.child(kit::icon("Check", current.icon.sm, current.accent))))
}

impl Appearance {
    fn interface_language_picker(&self, locale_code: &str, cx: &mut Context<Self>) -> Div {
        ui::segmented("language", crate::design::i18n::LANGUAGES.into_iter().map(|(code, name)| (code.into(), name.into())).collect(), locale_code,
            ui::pick_handler(|this: &mut Self, value: SharedString, window, cx| ui::run(&this.model, "setLocale", json!({"locale": value.as_ref()}), window, cx)), cx)
    }

    fn session_auto_archive_picker(&self, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let days = self.model.read(cx).store.snapshot["sessionAutoArchiveDays"].as_u64()
            .filter(|days| SESSION_AUTO_ARCHIVE_DAY_CHOICES.contains(days)).unwrap_or_default();
        let options = SESSION_AUTO_ARCHIVE_DAY_CHOICES.into_iter().map(|days| {
            let label = if days == 0 {
                pick(locale, "Nunca", "Never").to_owned()
            } else {
                pick(locale, "{days} dias", "{days} days").replace("{days}", &days.to_string())
            };
            (days.to_string().into(), label.into())
        }).collect();
        let select = ui::select("session-auto-archive-days", options, &days.to_string(), false,
            ui::pick_handler(|this: &mut Self, choice, window, cx| {
                if let Ok(days) = choice.parse::<u64>() {
                    ui::run(&this.model, "setSessionAutoArchiveDays", json!({ "days": days }), window, cx);
                }
            }), cx);
        let description = pick(locale,
            "Sessões favoritas, adiadas, em execução ou que aguardam resposta nunca são arquivadas automaticamente. Abrir uma sessão arquivada a desarquiva.",
            "Starred, snoozed, running, and waiting sessions are never archived automatically. Opening an archived session unarchives it.",
        );
        ui::row(pick(locale, "Arquivar sessões paradas", "Archive inactive sessions"), Some(description.into()), &theme)
            .child(select)
    }

    fn notifications_switch(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        Switch::new("notifications")
            .checked(notifications_switch_is_checked(&self.model.read(cx).store))
            .on_click(cx.listener(|this, is_enabled: &bool, window, cx| {
                ui::run(&this.model, "setNotificationsEnabled", json!({"enabled": *is_enabled}), window, cx);
            }))
    }

    fn style_picker(&self, locale_code: &str, cx: &mut Context<Self>) -> Div {
        let option = |value: &str, portuguese, english| (SharedString::from(value.to_owned()), SharedString::from(pick(locale_code, portuguese, english)));
        ui::segmented(
            "style",
            vec![option("default", "Padrão", "Default"), option("brutal", "Brutal", "Brutal"), option("glass", "Glass", "Glass")],
            &self.prefs.style,
            ui::pick_handler(|this: &mut Self, value: SharedString, _, cx| this.edit_prefs(|prefs| prefs.style = value.to_string(), cx)),
            cx,
        )
    }
}

fn typography_preview(locale_code: &str, theme: &Theme) -> Div {
    div().px(px(12.)).py(px(8.)).flex().flex_col().gap(px(4.))
        .child(ui::note(pick(locale_code, "Prévia", "Preview"), theme))
        .child(div().truncate().child(pick(locale_code, "O agente leu 12 arquivos e propôs 3 mudanças.", "The agent read 12 files and proposed 3 changes.")))
        .child(div().truncate().font_family(theme.mono.clone()).text_size(theme.text_code.size).child("const total = price * 1.08; // 0O 1lI"))
}

impl Render for Appearance {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let themes = self.theme_section(locale_code, cx);
        let ui_font = self.font_picker(false, locale_code, cx);
        let ui_size = self.size_stepper(false, locale_code, cx);
        let code_font = self.font_picker(true, locale_code, cx);
        let code_size = self.size_stepper(true, locale_code, cx);
        let language = self.interface_language_picker(locale_code, cx);
        let notifications = self.notifications_switch(cx);
        let style = self.style_picker(locale_code, cx);
        let reasoning = Switch::new("reasoning")
            .checked(self.prefs.show_reasoning)
            .on_click(cx.listener(|this, on: &bool, _, cx| {
                let on = *on;
                this.edit_prefs(|prefs| prefs.show_reasoning = on, cx);
            }));
        let prompt_summary = self.prompt_statistics.as_ref().and_then(|stats| stats.description(locale_code));
        let prompt_suggestions = Switch::new("prompt-suggestions")
            .checked(self.prefs.shows_prompt_suggestions)
            .on_click(cx.listener(|this, on: &bool, _, cx| {
                let on = *on;
                this.edit_prefs(|prefs| prefs.shows_prompt_suggestions = on, cx);
            }));
        let motion = Switch::new("reduce-motion")
            .checked(self.prefs.reduce_motion)
            .on_click(cx.listener(|this, on: &bool, _, cx| {
                let on = *on;
                this.edit_prefs(|prefs| prefs.reduce_motion = on, cx);
            }));
        let reset = ui::icon_action(
            "appearance-reset", "RotateCcw", pick(locale_code, "Restaurar padrões", "Restore defaults"), false, &theme,
            cx.listener(|this, _, window, cx| this.reset(window, cx)),
        );
        ui::panel(&theme)
            .child(ui::panel_header(pick(locale_code, "Aparência", "Appearance"), None, &theme).child(reset))
            .child(themes)
            .child(ui::row(pick(locale_code, "Estilo", "Style"), None, &theme).child(style))
            .child(ui::row(pick(locale_code, "Fonte da interface", "Interface font"), None, &theme).child(ui_font))
            .child(ui::row(pick(locale_code, "Tamanho da interface", "Interface size"), None, &theme).child(ui_size))
            .child(ui::row(pick(locale_code, "Fonte do código", "Code font"), None, &theme).child(code_font))
            .child(ui::row(pick(locale_code, "Tamanho do código", "Code size"), None, &theme).child(code_size))
            .child(ui::row(pick(locale_code, "Mostrar ou ocultar o raciocínio", "Show or hide reasoning"), None, &theme).child(reasoning))
            .child(ui::row(pick(locale_code, "Sugerir prompts ao digitar", "Suggest prompts while typing"), prompt_summary, &theme).child(prompt_suggestions))
            .child(self.session_auto_archive_picker(locale_code, cx))
            .child(ui::row(pick(locale_code, "Notificações", "Notifications"), None, &theme).child(notifications))
            .child(ui::row(pick(locale_code, "Reduzir movimento", "Reduce motion"), None, &theme).child(motion))
            .child(ui::row(pick(locale_code, "Idioma da interface", "Interface language"), None, &theme).child(language))
            .child(typography_preview(locale_code, &theme))
    }
}

fn notifications_switch_is_checked(store: &Store) -> bool {
    store.snapshot["notificationsEnabled"].as_bool().unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::{Store, notifications_switch_is_checked};
    use serde_json::json;

    #[test]
    fn notifications_switch_follows_snapshot_updates() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"notificationsEnabled": false}})).unwrap();
        assert!(!notifications_switch_is_checked(&store));
        store.event("snapshot", json!({"notificationsEnabled": true})).unwrap();
        assert!(notifications_switch_is_checked(&store));
    }
}
