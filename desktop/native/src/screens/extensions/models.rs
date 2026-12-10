use std::collections::HashSet;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::kit;
use crate::design::theme::Theme;

use super::catalog::{compact_with_regular_spaces, group_models_by_family};
use super::ui::{self, Tone, Variant};

pub struct Models {
    model: Entity<Model>,
    engine: String,
    models: Option<Result<Vec<Value>, String>>,
    busy: Option<String>,
    open: HashSet<String>,
}

fn task(name: &str, locale: &str) -> SharedString {
    match name {
        "quick" => pick(locale, "rápidas", "quick tasks"),
        "implement" => pick(locale, "implementação", "implementation"),
        "review" => pick(locale, "revisão", "review"),
        "frontend" => "frontend",
        "docs" => "docs",
        "debug" => pick(locale, "depuração", "debugging"),
        "architecture" => pick(locale, "arquitetura", "architecture"),
        "long" => pick(locale, "tarefas longas", "long tasks"),
        "research" => pick(locale, "pesquisa", "research"),
        "image" => pick(locale, "imagens", "images"),
        other => return other.to_owned().into(),
    }
    .into()
}

fn tier(name: &str, locale: &str) -> &'static str {
    match name {
        "fast" => pick(locale, "rápido", "fast"),
        "strong" => pick(locale, "forte", "strong"),
        _ => pick(locale, "equilibrado", "balanced"),
    }
}

fn text(value: &Value, pointer: &str) -> String {
    value.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_owned()
}

impl Models {
    pub fn new(model: Entity<Model>, engine: String, cx: &mut Context<Self>) -> Self {
        let mut this = Self { model, engine, models: None, busy: None, open: HashSet::new() };
        this.load(cx);
        this
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("modelProfiles", json!({ "engine": self.engine }), cx);
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.models = Some(answer.map(|list| list.as_array().cloned().unwrap_or_default()));
                this.busy = None;
                cx.notify();
            });
        })
        .detach();
    }

    fn decide(&mut self, family: String, verb: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let answer = super::run_host_command(&self.model, verb, json!({ "family": family }), window, cx);
        self.busy = Some(family);
        cx.spawn(async move |this, cx| {
            answer.await;
            let _ = this.update(cx, |this, cx| this.load(cx));
        })
        .detach();
        cx.notify();
    }

    fn summary(&self, key: String, label: String, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let fg = theme.fg;
        let chevron = if self.open.contains(&key) { "ChevronDown" } else { "ChevronRight" };
        div()
            .id(SharedString::from(format!("older-{key}")))
            .h(theme.control.md)
            .px(px(16.))
            .flex()
            .items_center()
            .gap(px(6.))
            .text_size(theme.text_sm.size)
            .text_color(theme.muted)
            .hover(move |style| style.text_color(fg))
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.open.remove(&key) {
                    this.open.insert(key.clone());
                }
                cx.notify();
            }))
            .child(kit::icon(chevron, theme.icon.xs, theme.muted))
            .child(label)
    }

    fn list(models: &[Value], locale: &str, theme: &Theme) -> Div {
        div().flex().flex_col().px(px(16.)).py(px(8.)).border_t_1().border_color(theme.line_subtle).children(
            models.iter().map(|item| {
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .min_h(theme.control.sm)
                    .child(div().min_w_0().truncate().child(text(item, "/model/name")))
                    .child(ui::line(text(item, "/model/id"), theme.subtle, theme).font_family(theme.mono.clone()))
                    .when(item["inherited"] == true, |this| {
                        let label = pick(locale, "herdado (não verificado)", "inherited (unverified)");
                        this.child(ui::badge(label, Tone::Warning, theme))
                    })
            }),
        )
    }

    fn family_head(&self, key: &str, lead: &Value, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let profile = &lead["profile"];
        let proposed = profile["status"] == "proposed";
        let busy = self.busy.as_deref() == Some(key);
        let mut head = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .text_size(theme.text_md.size)
                    .font_weight(FontWeight::MEDIUM)
                    .child(text(lead, "/model/name")),
            )
            .child(ui::line(text(lead, "/model/id"), theme.subtle, theme).font_family(theme.mono.clone()))
            .child(ui::badge(tier(&text(profile, "/tier"), locale), Tone::Neutral, theme))
            .when(lead["inherited"] == true, |this| {
                let label = pick(locale, "herdado (não verificado)", "inherited (unverified)");
                this.child(ui::badge(label, Tone::Warning, theme))
            })
            .when(proposed, |this| this.child(ui::badge(pick(locale, "proposto", "proposed"), Tone::Info, theme)));
        if proposed {
            let button = |id: &str, label: &'static str, verb: &'static str, cx: &mut Context<Self>| {
                let family = key.to_owned();
                ui::button(
                    SharedString::from(format!("{id}-{key}")),
                    label,
                    Variant::Secondary,
                    true,
                    busy,
                    theme,
                    cx.listener(move |this, _, window, cx| this.decide(family.clone(), verb, window, cx)),
                )
            };
            head = head
                .child(div().flex_1())
                .child(button("reject", pick(locale, "Rejeitar", "Reject"), "modelProfileReject", cx))
                .child(button("approve", pick(locale, "Aprovar", "Approve"), "modelProfileApprove", cx));
        }
        head
    }

    fn family_profile(&self, key: &str, head: Div, profile: &Value, locale: &str, theme: &Theme) -> Div {
        let strengths: Vec<SharedString> = profile["goodAt"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|name| name.as_str().map(|name| task(name, locale)))
            .collect();
        let context = profile.pointer("/facts/context").and_then(Value::as_f64).map(|tokens| {
            let tokens = compact_with_regular_spaces(tokens, locale);
            match locale {
                "pt" => format!("{tokens} de contexto"),
                _ => format!("{tokens} context"),
            }
        });
        let vision = (profile.pointer("/facts/vision") == Some(&Value::Bool(true)))
            .then(|| pick(locale, "lê imagens", "reads images").to_owned());
        let facts: Vec<String> = [context, vision].into_iter().flatten().collect();
        let sources = profile["sources"].as_array().cloned().unwrap_or_default();
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(16.))
            .child(head)
            .when(!strengths.is_empty(), |this| {
                this.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap(px(4.))
                        .children(strengths.into_iter().map(|label| ui::badge(label, Tone::Neutral, theme))),
                )
            })
            .when(!facts.is_empty(), |this| {
                this.child(ui::line(facts.join(" · "), theme.muted, theme).font_family(theme.mono.clone()))
            })
            .children(profile["note"].as_str().map(|note| ui::line(note.to_owned(), theme.subtle, theme)))
            .when(!sources.is_empty(), |this| this.child(self.source_links(key, &sources, theme)))
    }

    fn source_links(&self, key: &str, sources: &[Value], theme: &Theme) -> Div {
div().flex().flex_wrap().gap(px(12.)).text_size(theme.text_sm.size).children(
        sources.iter().enumerate().map(|(ix, source)| {
            let title = text(source, "/title");
            let item = div().id(SharedString::from(format!("source-{key}-{ix}")));
            match source["url"].as_str().map(str::to_owned) {
                Some(url) => {
                    let model = self.model.clone();
                    let fg = theme.fg;
                    item.text_color(theme.muted)
                        .hover(move |style| style.text_color(fg).underline())
                        .on_click(move |_, window, cx| {
                            super::run_host_command(&model, "openExternal", json!({ "url": url }), window, cx).detach()
                        })
                        .child(format!("{title} ↗"))
                }
                None => item.text_color(theme.subtle).child(title),
            }
        }),
    )
    }

    fn family(&self, key: &str, lead: &Value, older: &[Value], locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let profile = &lead["profile"];
        let head = self.family_head(key, lead, locale, theme, cx);
        let body = self.family_profile(key, head, profile, locale, theme);
        let mut card = div()
            .flex()
            .flex_col()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .child(body);
        if !older.is_empty() {
            let count = older.len();
            let label = match locale {
                "pt" => format!("Versões anteriores ({count})"),
                _ => format!("Older versions ({count})"),
            };
            card = card.child(
                div()
                    .border_t_1()
                    .border_color(theme.line_subtle)
                    .child(self.summary(key.to_owned(), label, theme, cx))
                    .when(self.open.contains(key), |this| this.child(Self::list(older, locale, theme))),
            );
        }
        card
    }
}

impl Render for Models {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let locale = self.model.read(cx).store.locale().to_owned();
        let models = match &self.models {
            None => {
                return div().flex().flex_col().gap(px(12.)).child(ui::skeleton(None, 80.)).child(ui::skeleton(None, 80.));
            }
            Some(Err(error)) => {
                return div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(8.))
                    .child(art::spot(Art::Error, true, theme))
                    .child(div().text_color(theme.error).child(error.clone()));
            }
            Some(Ok(models)) if models.is_empty() => {
                return ui::empty(
                    Some(Art::ConnectAgents),
                    pick(&locale, "Sem modelos", "No models"),
                    pick(&locale, "O agente não listou modelos.", "The agent listed no models."),
                    theme,
                );
            }
            Some(Ok(models)) => models.clone(),
        };
        let (grouped, unprofiled) = group_models_by_family(&models);
        let mut body = div().flex().flex_col().gap(px(12.));
        for (key, lead, older) in &grouped {
            body = body.child(self.family(key, lead, older, &locale, theme, cx));
        }
        if !unprofiled.is_empty() {
            let label = format!("{} {}", pick(&locale, "sem perfil", "no profile"), unprofiled.len());
            body = body.child(
                div()
                    .rounded(theme.radius_xl)
                    .border_1()
                    .border_color(theme.line)
                    .bg(theme.surface)
                    .child(self.summary("unprofiled".into(), label, theme, cx))
                    .when(self.open.contains("unprofiled"), |this| this.child(Self::list(&unprofiled, &locale, theme))),
            );
        }
        body
    }
}
