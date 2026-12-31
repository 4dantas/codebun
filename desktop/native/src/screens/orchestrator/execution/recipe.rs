use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HintIcon};
use super::*;
use crate::design::art::{self, Art};
use crate::screens::orchestrator::parts::{self, Variant, col, row, text_xs};

impl ExecutionPage<'_> {
    pub(super) fn recipe_section(&self, preview: Option<&str>, cx: &mut Context<Execution>) -> Option<Div> {
        if self.scope != PROJECT {
            return None;
        }
        let recipe = &self.settings["recipe"];
        let fingerprint = recipe["fingerprint"].as_str()?.to_owned();
        let preview_id = fingerprint.clone();
        let (locale, theme) = (self.locale, self.theme);
        let open = preview == Some(&fingerprint);
        let enabled = recipe["enabled"] == true;
        let title = pick(locale, "Receita do projeto", "Project recipe");
        let explanation = pick(
            locale,
            "Confira os comandos antes de ativar. O Goal pode executá-los neste computador.",
            "Check commands before enabling. The Goal can run them on this computer.",
        );
        let header = row()
            .child(parts::disclosure(
                DisclosureLabel { id: "recipe", open, title },
                theme,
                cx.listener(move |view, _, _, cx| {
                    view.preview_fingerprint = (!open).then(|| preview_id.clone());
                    cx.notify();
                }),
            ))
            .child(parts::hint_icon(HintIcon {
                id: "recipe-hint",
                glyph: "FileCog",
                size: theme.icon.sm,
                color: if enabled { theme.success } else { theme.subtle },
                label: explanation },
            ))
            .when(enabled, |header| {
                header.child(ui::badge(pick(locale, "Ativa", "Enabled"), theme.success, theme))
            });
        let mut section = col().gap(px(8.)).child(header);
        if open {
            let action = if enabled {
                pick(locale, "Desativar", "Disable")
            } else {
                pick(locale, "Ativar", "Enable")
            };
            let can_change = !self.is_saving && (enabled || !fingerprint.is_empty());
            section = section
                .child(
                    row()
                        .child(parts::hinted("recipe-art", ".codebun/recipe.json").child(art::spot(
                            Art::LocalExecution,
                            true,
                            theme,
                        )))
                        .child(ui::note(explanation, theme).flex_1()),
                )
                .child(
                    text_xs(theme)
                        .id("recipe-preview")
                        .p(px(12.))
                        .rounded(theme.radius_md)
                        .bg(theme.raised)
                        .font_family(theme.mono.clone())
                        .max_h(px(240.))
                        .overflow_y_scroll()
                        .child(recipe["summary"].as_str().unwrap_or_default().to_owned()),
                )
                .child(
                    row()
                        .gap(px(8.))
                        .justify_end()
                        .when(recipe["changed"] == true, |actions| {
                            actions.child(parts::button(
                                ButtonSpec {
                                    id: "revoke-recipe",
                                    glyph: Some("Ban"),
                                    label: pick(locale, "Desativar", "Disable"),
                                    variant: Variant::Secondary,
                                    enabled: !self.is_saving,
                                },
                                cx.listener(move |view, _, window, cx| {
                                    view.save_settings(PROJECT, Change::Recipe(String::new()), window, cx);
                                }),
                            ))
                        })
                        .child(parts::button(
                            ButtonSpec {
                                id: "enable-recipe",
                                glyph: Some("ShieldCheck"),
                                label: action,
                                variant: if enabled { Variant::Secondary } else { Variant::Primary },
                                enabled: can_change,
                            },
                            cx.listener(move |view, _, window, cx| {
                                let approval = if enabled { String::new() } else { fingerprint.clone() };
                                view.save_settings(PROJECT, Change::Recipe(approval), window, cx);
                            }),
                        )),
                );
        }
        Some(section)
    }
}
