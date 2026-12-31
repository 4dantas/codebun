use crate::screens::extensions::ui::{ButtonStyle, IconButtonLabel, IconButtonStyle, SegmentSelection};
use super::super::registry_controls::enabled_for_project;
use super::*;
use crate::design::{format::compact, kit, theme::Theme};
use gpui_kit::component::{Disableable as _, switch::Switch, text::TextView};
use gpui_kit::prelude::FluentBuilder as _;
use ui::{Tone, Variant};

fn skill_markdown(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n");
    if let Some(document) = normalized.strip_prefix("---\n")
        && let Some((metadata, body)) = document.split_once("\n---\n")
    {
        return format!("{body}\n\n\n```yaml\n{metadata}\n```");
    }
    normalized
}

impl ExtensionsScreen {
    pub(in crate::screens::extensions) fn skill_details(&self, entry: &Extension, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx).clone();
        let locale = &self.shown.locale;
        let key = &entry.id;
        let record = self.skills.record(key);
        let remote = self.skills.entries.iter().find(|skill| catalog_url(skill) == *key);
        let preview = &self.skills.preview;
        let is_reviewing = preview.key == *key;
        let mut body = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .child(self.skill_heading(entry, remote, &theme))
            .child(self.skill_actions(entry, record, &theme, cx));
        if !is_reviewing {
            body = body.children(self.repository_panel(entry, &theme, cx));
        }
        if let Some(record) = record {
            body = body.child(self.skill_switches(record, &theme, cx));
        }
        if is_reviewing && preview.loading {
            body = body.child(ui::skeleton(None, 24.)).child(ui::skeleton(None, 84.));
        } else if is_reviewing && let Some(error) = &preview.error {
            body = body.child(ui::line(error.clone(), theme.warning, &theme));
        } else if is_reviewing && preview.content.is_object() {
            body = body.child(self.skill_preview(&theme, cx));
        } else if let Some(record) = record {
            body = body.child(ui::labeled_value(pick(locale, "Origem", "Source"), text(record, "source"), &theme)).child(ui::labeled_value(
                pick(locale, "Caminho", "Path"),
                text(record, "path"),
                &theme,
            ));
        } else if let Some(remote) = remote {
            body = body.child(self.skill_info(remote, &theme));
            let hint = if catalog_ref(key).is_some() {
                pick(
                    locale,
                    "Revise o SKILL.md e os arquivos do GitHub antes de instalar.",
                    "Review SKILL.md and the GitHub files before installing.",
                )
            } else {
                pick(locale, "Para esta origem, consulte as instruções no skills.sh.", "For this source, see the instructions on skills.sh.")
            };
            body = body.child(ui::line(hint, theme.muted, &theme));
        }
        kit::page(SharedString::from(format!("skill-detail-{key}")), kit::READABLE_PAGE_WIDTH, body).flex_1().min_w_0()
    }

    fn skill_info(&self, remote: &Value, theme: &Theme) -> Div {
        let locale = &self.shown.locale;
        let mut facts = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .pt(px(16.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .child(ui::labeled_value(pick(locale, "Origem", "Source"), text(remote, "source"), theme))
            .child(ui::labeled_value("ID", text(remote, "skillId"), theme));
        let weeks: Vec<f64> = remote["weeklyInstalls"].as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
        let peak = weeks.iter().copied().fold(0., f64::max);
        if peak > 0. {
            const BAR_HEIGHT: f32 = 64.;
            let bars = div().w_full().flex().items_end().gap(px(8.)).children(weeks.iter().map(|&count| {
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(6.))
                    .child(div().w_full().h(px(BAR_HEIGHT * (count / peak) as f32)).rounded(theme.radius_sm).bg(theme.info.opacity(0.62)))
                    .child(ui::line(compact(count, locale), theme.muted, theme).text_size(theme.text_xs.size))
            }));
            facts = facts.child(
                div()
                    .my(px(8.))
                    .p(px(16.))
                    .max_w(px(540.))
                    .flex()
                    .flex_col()
                    .gap(px(16.))
                    .bg(theme.surface)
                    .border_1()
                    .border_color(theme.line_subtle)
                    .rounded(theme.radius_md)
                    .child(div().font_weight(FontWeight::MEDIUM).child(pick(locale, "Instalações por semana", "Weekly installs")))
                    .child(bars),
            );
        }
        facts
    }

    fn skill_heading(&self, entry: &Extension, remote: Option<&Value>, theme: &Theme) -> Div {
        let locale = &self.shown.locale;
        let mut title = div().flex().items_center().gap(px(8.)).flex_wrap().child(kit::page_header(entry.name.clone(), theme).mb_0().w_auto());
        if remote.is_some_and(|skill| skill["isOfficial"] == true) {
            title = title.child(ui::badge(pick(locale, "Oficial", "Official"), Tone::Info, theme));
        }
        if entry.installed() {
            title = title.child(ui::badge(pick(locale, "Instalada", "Installed"), Tone::Success, theme));
        }
        let mut caption = entry.publisher.clone();
        if let Some(count) = remote.and_then(|skill| skill["installs"].as_f64()) {
            caption.push_str(&format!("  ·  {} {}", compact(count, locale), pick(locale, "instalações", "installs")));
        }
        div().flex().items_start().gap(px(16.)).child(self.mark(entry, true, theme)).child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(title)
                .when(!caption.is_empty(), |panel| panel.child(ui::line(caption, theme.subtle, theme)))
                .when(!entry.description.is_empty(), |panel| panel.child(div().text_color(theme.muted).child(entry.description.clone()))),
        )
    }

    fn skill_actions(&self, entry: &Extension, record: Option<&Value>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        if entry.state == State::Checking && entry.id.starts_with(CATALOG_PREFIX) {
            return div().child(skeletons::action(theme));
        }
        let key = entry.id.clone();
        let locale = &self.shown.locale;
        let preview = &self.skills.preview;
        let busy = self.pending.is_some() || (preview.key == key && preview.loading);
        let mut actions = div().flex().items_center().flex_wrap().gap(px(8.));
        let source = if key.starts_with(CATALOG_PREFIX) { key.clone() } else { record.map(|skill| text(skill, "source")).unwrap_or_default() };
        if preview.key == key && preview.content["token"].is_string() {
            let content = preview.content.clone();
            let label = if content["status"] == "update" { pick(locale, "Atualizar", "Update") } else { pick(locale, "Instalar", "Install") };
            actions = actions.child(ui::button_icon(
                "install-skill",
                IconButtonStyle { glyph: "Download", label, variant: Variant::Primary, is_disabled: busy, theme },
                cx.listener(move |screen, _, window, cx| screen.confirm_skill(&content, window, cx)),
            ));
        } else if let Some(reference) = catalog_ref(&source) {
            let label = if record.is_some() {
                pick(locale, "Verificar atualização", "Check for update")
            } else {
                pick(locale, "Revisar e instalar", "Review and install")
            };
            let target = key.clone();
            actions = actions.child(ui::button(
                "review-skill",
                label,
                ButtonStyle { variant: Variant::Primary, is_small: true, is_disabled: busy, theme },
                cx.listener(move |screen, _, _, cx| screen.request_skill_preview(target.clone(), reference.clone(), cx)),
            ));
        }
        actions = self.skill_source_links(actions, source, theme);
        if let Some(record) = record {
            return self.local_skill_actions(actions, key, record, cx);
        }
        if key == "import" {
            actions = actions.child(ui::button(
                "cancel-import",
                pick(locale, "Cancelar", "Cancel"),
                ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: busy, theme },
                cx.listener(|screen, _, _, cx| screen.select("", cx)),
            ));
        }
        actions
    }

    fn skill_source_links(&self, mut actions: Div, source: String, theme: &Theme) -> Div {
        let locale = &self.shown.locale;
        if source.starts_with(CATALOG_PREFIX) {
            actions = actions.child(ui::button_icon(
                "open-skill",
                IconButtonStyle {
                    glyph: "ExternalLink",
                    label: pick(locale, "Detalhes e auditorias no skills.sh", "Details and audits on skills.sh"),
                    variant: Variant::Secondary,
                    is_disabled: false,
                    theme,
                },
                move |_, _, cx| cx.open_url(&source),
            ));
        }
        actions
    }

    fn local_skill_actions(&self, actions: Div, key: String, record: &Value, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let theme = &Theme::global(cx).clone();
        let busy = self.pending.is_some() || self.skills.preview.loading;
        let name = text(record, "name");
        let path = text(record, "path");
        let record = record.clone();
        actions
            .child(ui::button(
                "read-skill",
                "SKILL.md",
                ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: busy, theme },
                cx.listener(move |screen, _, _, cx| screen.request_skill_preview(key.clone(), json!({"name":name}), cx)),
            ))
            .child(ui::icon_button(
                "open-skill-folder",
                IconButtonLabel {
                    name: "FolderOpen",
                    label: pick(locale, "Abrir pasta", "Open folder"),
                    is_disabled: false,
                    theme,
                },
                move |_, _, cx| {
                    if let Some(folder) = std::path::Path::new(&path).parent() {
                        cx.open_with_system(folder);
                    }
                },
            ))
            .child(ui::button(
                "remove-skill",
                pick(locale, "Remover", "Remove"),
                ButtonStyle { variant: Variant::Danger, is_small: true, is_disabled: busy, theme },
                cx.listener(move |screen, _, window, cx| screen.confirm_skill(&record, window, cx)),
            ))
    }

    fn skill_switches(&self, record: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let name = text(record, "name");
        let global = record["enabled"] == true;
        let busy = self.pending.is_some();
        let mut controls = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .p(px(14.))
            .rounded(theme.radius_md)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .child(
                Switch::new("skill-global").label(pick(locale, "Ativa globalmente", "Enabled globally")).checked(global).disabled(busy).on_change(
                    cx.listener(move |screen, enabled: &bool, window, cx| {
                        screen.change_skill("skillRegistryToggle", json!({"name":name,"enabled":enabled}), window, cx);
                    }),
                ),
            );
        if let Some((_, path)) = self.index_root() {
            let name = text(record, "name");
            let folder = path.clone();
            let project = Switch::new("skill-project")
                .label(pick(locale, "Ligado neste projeto", "Enabled in this project"))
                .checked(global && enabled_for_project(record, &path))
                .disabled(!global || busy);
            controls = controls.child(
                div()
                    .flex()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(project.on_change(cx.listener(move |screen, enabled: &bool, window, cx| {
                        screen.change_skill("skillRegistryToggle", json!({"name":name,"enabled":enabled,"projectPath":path}), window, cx);
                    })))
                    .child(ui::line(folder, theme.subtle, theme)),
            );
        }
        controls
    }

    fn skill_preview(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let preview = &self.skills.preview;
        let content = &preview.content;
        let screen = cx.weak_entity();
        let tabs = ui::segmented(
            SegmentSelection {
                id: "skill-tabs",
                labels: &[pick(locale, "Sobre", "About"), "SKILL.md", pick(locale, "Arquivos", "Files")],
                selected: preview.tab,
            },
            theme,
            move |index, _, cx| {
                let _ = screen.update(cx, |screen, cx| {
                    screen.skills.preview.tab = index;
                    cx.notify();
                });
            },
        );
        let mut panel = div().flex().flex_col().gap(px(12.)).border_t_1().border_color(theme.line_subtle).pt(px(12.));
        match content["status"].as_str() {
            Some("current") => panel = panel.child(ui::line(pick(locale, "Versão atual instalada.", "Up to date."), theme.success, theme)),
            Some("conflict") => {
                panel = panel.child(ui::line(
                    pick(locale, "Já existe uma skill com esse nome.", "A skill with this name already exists."),
                    theme.warning,
                    theme,
                ))
            }
            _ => {}
        }
        panel = panel.child(div().flex().child(tabs));
        match preview.tab {
            1 => panel.child(
                TextView::markdown("skill-document", skill_markdown(content["markdown"].as_str().unwrap_or_default()))
                    .selectable(true)
                    .link(|_, _| None)
                    .image_source(|_| ImageSource::Custom(std::sync::Arc::new(|_, _| None))),
            ),
            2 => panel.children(
                content["files"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|path| path.as_str())
                    .map(|path| ui::line(path.to_owned(), theme.muted, theme).font_family(theme.mono.clone())),
            ),
            _ => panel
                .child(text(content, "description"))
                .child(ui::labeled_value(pick(locale, "Origem", "Source"), text(content, "source"), theme))
                .child(ui::labeled_value(pick(locale, "Nome", "Name"), text(content, "name"), theme)),
        }
    }
}
