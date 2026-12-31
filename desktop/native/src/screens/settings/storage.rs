use crate::screens::settings::ui::SettingsRequest;
use std::time::Duration;

use gpui_kit::component::button::{Button, ButtonVariant};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::progress::Progress;
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::super::usage::format::date_time;
use crate::design::format::bytes;
use super::ui;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

const CATEGORIES: [(&str, &str, &str, &str, &str); 7] = [
    ("database", "Banco de dados", "Database",
     "Eventos de ferramentas por 30 dias. Telemetria de voz por 90 dias. Histórico de conversas e preferências preservados.",
     "Tool events for 30 days. Voice telemetry for 90 days. Conversation history and preferences kept."),
    ("worktrees", "Áreas de trabalho de agentes", "Agent worktrees",
     "Áreas órfãs e alterações concluídas sem revisão por 7 dias. Alterações já tratadas podem ser limpas antes.",
     "Orphaned worktrees and finished unreviewed changes for 7 days. Handled changes may be cleaned sooner."),
    ("voice", "Modelos de voz", "Voice models", "Preservados", "Kept"),
    ("codegraph", "CodeGraph", "CodeGraph", "Versões antigas em desuso após 7 dias", "Old unused versions after 7 days"),
    ("lightpanda", "Lightpanda", "Lightpanda", "Versões antigas em desuso após 7 dias", "Old unused versions after 7 days"),
    ("clipboard", "Área de transferência", "Clipboard", "Anexos sem uso após 7 dias", "Unused attachments after 7 days"),
    ("processes", "Atalhos de processos", "Process shortcuts", "7 dias", "7 days"),
];

fn total_bytes(status: &Value) -> f64 {
    CATEGORIES.iter().filter_map(|category| status["sizes"][category.0].as_f64()).sum()
}

fn is_cleanup_running(phase: &str) -> bool {
    !matches!(phase, "idle" | "failed")
}

fn phase_text(phase: &str, locale: &str) -> &'static str {
    let (portuguese, english) = match phase {
        "waiting" => ("Aguardando o fim dos turnos ativos…", "Waiting for active turns to finish…"),
        "files" => ("Limpando arquivos antigos…", "Cleaning up old files…"),
        "retention" => ("Removendo telemetria expirada…", "Removing expired telemetry…"),
        "details" => ("Compactando eventos de ferramentas…", "Compacting tool events…"),
        "vacuum" => ("Preparando o banco para recuperar espaço…", "Preparing the database to reclaim space…"),
        "reclaim" => ("Recuperando espaço no banco…", "Reclaiming database space…"),
        "checkpoint" => ("Finalizando a limpeza do banco…", "Finishing database cleanup…"),
        "failed" => ("A limpeza não pôde ser concluída.", "Cleanup could not finish."),
        _ => ("", ""),
    };
    pick(locale, portuguese, english)
}

pub struct Storage {
    model: Entity<Model>,
    status: Option<Value>,
    has_failed: bool,
    is_starting_cleanup: bool,
    poll_task: Option<Task<()>>,
    _changes: Subscription,
}

impl Storage {
    pub fn new(model: Entity<Model>, _: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = ui::redraw(&model, cx);
        Self { model, status: None, has_failed: false, is_starting_cleanup: false, poll_task: None, _changes }
    }

    fn is_on_screen(&self, cx: &App) -> bool {
        let state = &self.model.read(cx).store.ui;
        state.view == "settings" && state.settings_section.as_deref() == Some("storage")
    }

    fn start_poll(&mut self, cx: &mut Context<Self>) {
        self.poll_task = Some(cx.spawn(async move |this, cx| {
            loop {
                let Ok(answer) = this.update(cx, |this, cx| this.model.read(cx).call("storageMaintenance", Value::Null, cx)) else { return };
                let answer = answer.await;
                let Ok(wait) = this.update(cx, |this, cx| {
                    cx.notify();
                    this.apply_maintenance_status(answer.ok())
                }) else { return };
                let Some(wait) = wait else { return };
                cx.background_executor().timer(Duration::from_secs(wait)).await;
                let seen = this.update(cx, |this, cx| {
                    let visible = this.is_on_screen(cx);
                    if !visible {
                        this.poll_task = None;
                    }
                    visible
                });
                if !seen.unwrap_or(false) {
                    return;
                }
            }
        }));
    }

    fn apply_maintenance_status(&mut self, answer: Option<Value>) -> Option<u64> {
        match answer {
            Some(status) if status.is_object() => {
                let wait = if status["phase"] == "idle" { 5 } else { 1 };
                self.has_failed = false;
                self.status = Some(status);
                Some(wait)
            }
            _ => {
                self.has_failed = true;
                None
            }
        }
    }

    fn start_cleanup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.is_starting_cleanup = true;
        ui::request(SettingsRequest { model: &self.model, command: "storageMaintenance", input: json!({"clean": true}) }, window, cx, |this, answer, window, cx| {
            this.is_starting_cleanup = false;
            match answer {
                Ok(status) if status.is_object() => {
                    this.status = Some(status);
                    this.start_poll(cx);
                }
                Ok(_) => {}
                Err(error) => ui::toast_error(error, window, cx),
            }
        });
        cx.notify();
    }

    fn confirm_cleanup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let (title, clean, cancel) = (
            pick(locale_code, "Limpar o armazenamento do CodeBun?", "Clean up CodeBun storage?"),
            pick(locale_code, "Limpar agora", "Clean now"),
            pick(locale_code, "Cancelar", "Cancel"),
        );
        let text = pick(locale_code,
            "Roda em segundo plano quando não houver turnos ativos e aplica os prazos de cada categoria. A primeira vez pode levar alguns minutos.",
            "Runs in the background when no turns are active and applies each category's retention. The first run may take a few minutes.");
        let view = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let view = view.clone();
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(cancel)
                .ok_text(clean)
                .ok_variant(ButtonVariant::Danger)
                .on_ok(move |_, window, cx| {
                    let _ = view.update(cx, |this, cx| this.start_cleanup(window, cx));
                    true
                });
            dialog.width(px(420.)).title(title).description(text).button_props(buttons)
        });
    }
}

fn category_sizes(status: &Value, locale_code: &str, theme: &Theme) -> Div {
        ui::panel(theme).children(CATEGORIES.iter().enumerate().map(|(index, (key, portuguese, english, kept_portuguese, kept_english))| {
            let row = ui::row(pick(locale_code, portuguese, english), None, theme)
                .child(ui::info_hint(("storage-kept", index), pick(locale_code, kept_portuguese, kept_english), theme))
                .child(bytes(status["sizes"][key].as_f64().unwrap_or(0.), locale_code));
            if index + 1 == CATEGORIES.len() { row.border_b_0() } else { row }
        }))
}

struct CleanupStatus<'a> {
    status: &'a Value,
    retry: Button,
    error: &'static str,
}

impl Storage {
    fn cleanup_summary(
        &self,
        CleanupStatus { status, retry, error }: CleanupStatus<'_>,
        locale_code: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let phase = status["phase"].as_str().unwrap_or("idle").to_owned();
        let last_at: SharedString = match status["last"]["at"].as_str() {
            Some(at) => date_time(at, locale_code).into(),
            None => pick(locale_code, "Ainda não realizada", "No cleanup yet").into(),
        };
        let clean = ui::button("storage-clean", pick(locale_code, "Limpar agora", "Clean now")).disabled(is_cleanup_running(&phase) || self.is_starting_cleanup)
            .on_click(cx.listener(|this, _, window, cx| this.confirm_cleanup(window, cx)));
        let freed = status["last"]["bytes"].as_f64().map(|freed| pick(locale_code, "{bytes} liberados", "{bytes} freed").replace("{bytes}", &bytes(freed, locale_code)));
        let mut summary = ui::panel(theme)
            .child(ui::row(bytes(total_bytes(&status), locale_code), None, theme).child(clean))
            .child(ui::row(pick(locale_code, "Última limpeza", "Last cleanup"), Some(last_at), theme).children(freed).map(|row| if phase != "idle" || self.has_failed { row } else { row.border_b_0() }));
        if phase != "idle" || self.has_failed {
            let mut progress = div().px(px(16.)).py(px(12.)).flex().flex_col().items_start().gap(px(8.))
                .child(if self.has_failed { error } else { phase_text(&phase, locale_code) });
            if is_cleanup_running(&phase) {
                progress = progress.child(Progress::new("storage-progress").value(status["progress"].as_f64().unwrap_or(0.) as f32 * 100.));
            }
            if self.has_failed {
                progress = progress.child(retry);
            }
            summary = summary.child(progress);
        }
        summary
    }
}

impl Render for Storage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.poll_task.is_none() && !self.has_failed {
            self.start_poll(cx);
        }
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let retry = ui::button("storage-retry", pick(locale_code, "Tentar novamente", "Try again")).on_click(cx.listener(|this, _, _, cx| {
            this.has_failed = false;
            this.start_poll(cx);
            cx.notify();
        }));
        let error = pick(locale_code, "Não foi possível consultar o armazenamento.", "Could not read storage usage.");
        let Some(status) = self.status.clone() else {
            return if self.has_failed {
                div().flex().flex_col().items_start().gap(px(8.)).child(error).child(retry)
            } else {
                div().child(ui::skeleton(64., &theme))
            };
        };
        let summary = self.cleanup_summary(CleanupStatus { status: &status, retry, error }, locale_code, &theme, cx);
        let categories = category_sizes(&status, locale_code, &theme);
        div().flex().flex_col().gap(px(12.)).child(summary).child(categories)
    }
}

#[cfg(test)]
mod tests {
    use super::{is_cleanup_running, total_bytes};
    use serde_json::json;

    #[test]
    fn totals_the_listed_categories_and_knows_when_busy() {
        assert_eq!(total_bytes(&json!({"sizes": {"database": 10, "voice": 5, "other": 100}})), 15.);
        assert!(is_cleanup_running("vacuum"));
        assert!(!is_cleanup_running("idle") && !is_cleanup_running("failed"));
    }
}
