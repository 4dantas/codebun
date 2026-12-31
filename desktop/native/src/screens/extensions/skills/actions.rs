use crate::design::WindowScope;
use crate::screens::extensions::ui::ButtonStyle;
use super::super::{dialog, footer, run_host_command};
use super::*;
use crate::design::theme::Theme;
use gpui_kit::component::{WindowExt as _, notification::Notification};
use ui::Variant;

struct ConfirmSkill {
    screen: WeakEntity<ExtensionsScreen>,
    locale: String,
    source: String,
    token: Option<String>,
    name: String,
    is_update: bool,
}

impl ExtensionsScreen {
    pub(super) fn choose_skill_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selection = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(pick(&self.shown.locale, "Importar pasta da skill", "Import skill folder").into()),
        });
        let window = window.window_handle();
        let failure = pick(&self.shown.locale, "Não foi possível abrir o seletor de pastas: {error}", "Couldn't open the folder picker: {error}");
        cx.spawn(async move |screen, cx| {
            let paths = match selection.await {
                Ok(Ok(Some(paths))) => paths,
                Ok(Err(error)) => {
                    let message = failure.replace("{error}", &error.to_string());
                    let _ = window.update(cx, |_, window, cx| crate::shell::toast_error(message, window, cx));
                    return;
                }
                _ => return,
            };
            let Some(directory) = paths.first().and_then(|path| path.to_str()) else { return };
            let _ = screen.update(cx, |screen, cx| {
                if screen.kind_filter != Some(Kind::Skill) {
                    return;
                }
                screen.selected = "import".into();
                screen.skills.import_path = Some(directory.to_owned());
                screen.request_skill_preview("import".into(), json!({"directory":directory}), cx);
            });
        })
        .detach();
    }

    pub(super) fn confirm_skill(&self, record: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.shown.locale.clone();
        let confirmation = ConfirmSkill {
            screen: cx.weak_entity(),
            locale,
            source: text(record, "source"),
            token: record["token"].as_str().map(str::to_owned),
            name: text(record, "name"),
            is_update: record["status"] == "update",
        };
        let title = format!("{} {}?", confirmation.action_label(), confirmation.name);
        dialog(title.into(), 460., cx.new(|_| confirmation).into(), WindowScope { window, cx });
    }

    pub(super) fn change_skill(&mut self, command: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        if self.pending.is_some() {
            return;
        }
        self.pending = Some(command.into());
        let reply = run_host_command(&self.model, command, input, WindowScope { window, cx });
        let window = window.window_handle();
        cx.spawn(async move |screen, cx| {
            let response = reply.await;
            let _ = window.update(cx, |_, window, cx| {
                let _ = screen.update(cx, |screen, cx| {
                    screen.pending = None;
                    if response.is_some() {
                        screen.reload_skills(cx);
                        if command != "skillRegistryToggle" {
                            screen.skills.clear_preview();
                            let label = if command == "skillPackageInstall" {
                                pick(&screen.shown.locale, "Skill instalada", "Skill installed")
                            } else {
                                pick(&screen.shown.locale, "Skill removida", "Skill removed")
                            };
                            window.push_notification(Notification::success(label), cx);
                        }
                    }
                    cx.notify();
                });
            });
        })
        .detach();
        cx.notify();
    }
}

impl ConfirmSkill {
    fn action_label(&self) -> &'static str {
        if self.token.is_none() {
            pick(&self.locale, "Remover", "Remove")
        } else if self.is_update {
            pick(&self.locale, "Atualizar", "Update")
        } else {
            pick(&self.locale, "Instalar", "Install")
        }
    }
}

impl Render for ConfirmSkill {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let notice = if self.token.is_none() {
            pick(
                &self.locale,
                "A cópia local e seus arquivos serão apagados de todos os projetos.",
                "The local copy and its files will be removed for all projects.",
            )
        } else if self.is_update {
            pick(
                &self.locale,
                "Substituir o pacote pela versão revisada e manter as preferências?",
                "Replace the package with the reviewed version and keep preferences?",
            )
        } else {
            pick(
                &self.locale,
                "A skill ficará ativa em todos os projetos. Instale apenas se confiar na origem.",
                "This skill will be enabled in all projects. Only install from a trusted source.",
            )
        };
        div().flex().flex_col().gap(px(12.)).child(notice).child(ui::line(self.source.clone(), theme.muted, &theme)).child(
            footer()
                .child(ui::button(
                    "cancel-skill",
                    pick(&self.locale, "Cancelar", "Cancel"),
                    ButtonStyle { variant: Variant::Secondary, is_small: false, is_disabled: false, theme: &theme },
                    |_, window, cx| window.close_dialog(cx),
                ))
                .child(ui::button(
                    "confirm-skill",
                    self.action_label(),
                    ButtonStyle {
                        variant: if self.token.is_none() { Variant::Danger } else { Variant::Primary },
                        is_small: false,
                        is_disabled: false,
                        theme: &theme,
                    },
                    cx.listener(|confirm, _, window, cx| {
                        window.close_dialog(cx);
                        let _ = confirm.screen.update(cx, |screen, cx| match &confirm.token {
                            Some(token) => screen.change_skill("skillPackageInstall", json!({"token":token}), window, cx),
                            None => screen.change_skill("skillRegistryRemove", json!({"name":confirm.name}), window, cx),
                        });
                    }),
                )),
        )
    }
}
