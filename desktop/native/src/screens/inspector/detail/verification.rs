use crate::screens::orchestrator::parts::{DisclosureLabel, HintIcon};
use super::*;
use crate::screens::orchestrator::parts::text_xs;

fn placement(reason: &str, locale: &str) -> &'static str {
    match reason {
        "review" => pick(locale, "Revisão local", "Local review"),
        "capacity" => pick(locale, "Capacidade disponível", "Available capacity"),
        "rerouted" => pick(locale, "Destino inicial indisponível", "Original target unavailable"),
        "isolated" => pick(locale, "Execução isolada", "Isolated execution"),
        "recovered" => pick(locale, "Resultado recuperado", "Recovered result"),
        "ssh" => "SSH",
        _ => pick(locale, "Destino", "Target"),
    }
}

fn transfer_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.)
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024. * 1024.))
    }
}

impl TaskDetail {
    pub(super) fn execution_label(&self, locale: &str, theme: &Theme) -> Div {
        let task = &self.task;
        let name = task
            .machine_name
            .as_ref()
            .or(task.execution_target.as_ref())
            .cloned()
            .unwrap_or_else(|| {
                if task.isolated && model::terminal(&task.state) {
                    pick(locale, "Destino não confirmado", "Target not confirmed").to_owned()
                } else if task.isolated || task.state == "queued" {
                    pick(locale, "Aguardando destino", "Awaiting target").to_owned()
                } else {
                    pick(locale, "Este computador", "This computer").to_owned()
                }
            });
        let reason = placement(task.placement_reason.as_deref().unwrap_or_default(), locale);
        let glyph = if task.execution_target.is_some() {
            "Server"
        } else {
            "AppWindow"
        };
        row()
            .gap(px(6.))
            .text_color(theme.muted)
            .child(parts::hint_icon(HintIcon {
                id: "execution-target",
                glyph,
                size: theme.icon.sm,
                color: theme.subtle,
                label: reason,
            }))
            .child(text_xs(theme).min_w_0().truncate().child(name))
            .children(task.transfer_bytes.map(|bytes| {
                parts::hinted("transfer-size", pick(locale, "Cópia enviada", "Snapshot sent"))
                    .child(kit::icon("ArrowUp", theme.icon.xs, theme.subtle))
                    .child(mono_xs(theme).child(transfer_size(bytes)))
            }))
    }

    pub(super) fn execution_history(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        if self.task.history.is_empty() {
            return None;
        }
        let mut panel = col().gap(px(6.)).child(parts::disclosure(
            DisclosureLabel { id: "history", open: self.is_history_open, title: pick(locale, "Histórico", "History") },
            theme,
            cx.listener(|detail, _, _, cx| {
                detail.is_history_open = !detail.is_history_open;
                cx.notify();
            }),
        ));
        for (index, event) in self.task.history.iter().enumerate().filter(|_| self.is_history_open) {
            let (_, portuguese, english) = model::state_style(&event.state);
            panel = panel.child(
                row()
                    .child(mono_xs(theme).text_color(theme.subtle).child(clock(&event.at, locale)))
                    .child(parts::state_icon(("event", index), &event.state, locale, theme))
                    .child(text_xs(theme).child(pick(locale, portuguese, english)))
                    .children(
                        event
                            .target
                            .as_ref()
                            .map(|target| text_xs(theme).truncate().text_color(theme.muted).child(target.clone())),
                    )
                    .children(
                        event
                            .bytes
                            .map(|bytes| mono_xs(theme).text_color(theme.subtle).child(transfer_size(bytes))),
                    )
                    .children(event.reason.as_ref().map(|reason| {
                        parts::hint_icon(HintIcon {
                            id: ("why", index),
                            glyph: "Info",
                            size: theme.icon.xs,
                            color: theme.subtle,
                            label: placement(reason, locale),
                        })
                    })),
            );
        }
        Some(panel)
    }

    pub(super) fn verification(&self, locale: &str, theme: &Theme) -> Option<Div> {
        let checks = self
            .task
            .outcome
            .as_ref()
            .map(|outcome| outcome.checks.as_slice())
            .unwrap_or_default();
        let evidence = self
            .task
            .change_set
            .as_ref()
            .map(|change| change.evidence.as_slice())
            .unwrap_or_default();
        if checks.is_empty() && evidence.is_empty() {
            return None;
        }
        let mut panel = col().gap(px(6.)).p(px(10.)).rounded(theme.radius_md).bg(theme.raised);
        for (index, check) in checks.iter().enumerate() {
            let (icon, color) = if check.passed {
                ("CheckCircle2", theme.success)
            } else {
                ("CircleAlert", theme.error)
            };
            let origin = match check.origin.as_str() {
                "remote" => pick(locale, "Remoto", "Remote"),
                "project" => pick(locale, "Projeto", "Project"),
                _ => pick(locale, "Agente", "Agent"),
            };
            let tooltip = format!(
                "{origin} · {}\n{}",
                check.command,
                check.output.as_deref().unwrap_or_default()
            );
            panel = panel.child(
                row()
                    .child(parts::hint_icon(HintIcon {
                        id: ("check", index),
                        glyph: icon,
                        size: theme.icon.sm,
                        color,
                        label: tooltip,
                    }))
                    .child(text_xs(theme).font_family(theme.mono.clone()).truncate().child(check.command.clone())),
            );
        }
        for (index, path) in evidence.iter().enumerate() {
            let Some(name) = std::path::Path::new(path).file_name().map(|name| name.to_string_lossy().to_string())
            else {
                continue;
            };
            let path = path.clone();
            let reveal = path.clone();
            let label = pick(locale, "Copiar caminho", "Copy path");
            panel = panel.child(
                row()
                    .child(kit::icon("File", theme.icon.sm, theme.subtle))
                    .child(text_xs(theme).flex_1().truncate().child(name))
                    .child(
                        kit::icon_button(
                            ("show-evidence", index),
                            "FolderOpen",
                            pick(locale, "Mostrar evidência", "Show evidence"),
                            theme,
                        )
                        .on_click(move |_, _, cx| cx.reveal_path(std::path::Path::new(&reveal))),
                    )
                    .child(
                        kit::icon_button(("copy-evidence", index), "Copy", label, theme)
                            .on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(path.clone()))),
                    ),
            );
        }
        Some(panel)
    }
}
