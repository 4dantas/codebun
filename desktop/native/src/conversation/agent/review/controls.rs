use super::*;

impl Review {
    pub(super) fn render_heading(&self, locale: &str, restored: bool, theme: &Theme) -> Option<Div> {
        if restored {
            return Some(review_note(pick(locale, "Arquivos restaurados", "Files restored"), theme));
        } else if self.confirming && self.can_restore() {
            return Some(review_note(
                pick(
                    locale,
                    "Os arquivos voltam ao estado anterior a este pedido. A conversa continua e dá para desfazer.",
                    "Files return to how they were before this request. The conversation stays, and you can undo.",
                ),
                theme,
            ));
        } else if !self.restore_only {
            let scope = pick(
                locale,
                "Compara o checkpoint com os arquivos salvos agora. Inclui alterações posteriores, suas ou de outros agentes; não inclui edições ainda não salvas.",
                "Compares the checkpoint with files saved now. Includes later changes by you or other agents; excludes unsaved edits.",
            );
            return Some(div().flex().justify_end().child(
                div().id("checkpoint-scope").tooltip(crate::design::key_badge::plain_tooltip(scope)).child(kit::icon(
                    "Info",
                    theme.icon.sm,
                    theme.subtle,
                )),
            ));
        }
        None
    }

    pub(super) fn render_checkpoint_picker(&self, checkpoints: Vec<Value>, cx: &mut Context<Self>) -> Div {
        let review = cx.entity().downgrade();
        let current_label = self.target().map(Self::label).unwrap_or_default();
        div().mt(px(12.)).flex().child(Button::new("checkpoint-pick").small().outline().label(current_label).dropdown_menu(
            move |menu, _, _| {
                checkpoints.iter().fold(menu, |menu, checkpoint| {
                    let (review, checkpoint_key) = (review.clone(), key(checkpoint));
                    menu.item(PopupMenuItem::new(Self::label(checkpoint)).on_click(move |_, _, cx| {
                        let _ = review.update(cx, |this, cx| {
                            this.selected = checkpoint_key.clone();
                            this.compare(cx);
                            cx.notify();
                        });
                    }))
                })
            },
        ))
    }

    pub(super) fn render_comparison(
        &self,
        mut body: Div,
        ComparisonStatus { locale, restored, has_checkpoints }: ComparisonStatus<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        if let Some(error) = &self.error {
            body = body.child(
                div()
                    .mt(px(8.))
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.error)
                    .child(error.clone()),
            );
        } else if self.items.is_none() || (has_checkpoints && self.patch.is_none()) {
            body = body.child(review_note(pick(locale, "Carregando alterações…", "Loading changes…"), theme));
        } else if !has_checkpoints {
            body = body.child(review_note(
                if self.restore_only {
                    pick(locale, "Nenhum ponto de retorno.", "No checkpoint.")
                } else {
                    pick(
                        locale,
                        "Não há checkpoint disponível para esta mensagem ou conversa. Checkpoints exigem um projeto Git.",
                        "No checkpoint is available for this message or conversation. Checkpoints require a Git project.",
                    )
                },
                theme,
            ));
        } else if self.has_nothing_to_restore() && !restored {
            body = body.child(review_note(
                pick(locale, "Nenhuma alteração desde o checkpoint.", "No changes since the checkpoint."),
                theme,
            ));
        } else if let Some((compared, cut)) = &self.patch
            && !restored
            && !self.restore_only
        {
            if *cut {
                body = body.child(review_note(
                    pick(
                        locale,
                        "A comparação é extensa e foi abreviada. Abra o controle de versão para revisar os arquivos completos.",
                        "This large comparison was shortened. Open source control to review the complete files.",
                    ),
                    theme,
                ));
            }
            body = body.child(render_checkpoint_patch(compared, theme, cx));
        }
        body
    }

    pub(super) fn render_footer(
        &self,
        locale: &str,
        RestoreStatus { restored, blocked }: RestoreStatus,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let can_restore = self.can_restore() && !restored;
        let can_undo = self.undo_target().is_some();
        let is_cancel = self.confirming && can_restore;
        div()
            .mt(px(16.))
            .flex()
            .justify_end()
            .gap(px(8.))
            .child(
                Button::new("checkpoint-close")
                    .small()
                    .ghost()
                    .disabled(self.working)
                    .label(if is_cancel { pick(locale, "Cancelar", "Cancel") } else { pick(locale, "Fechar", "Close") })
                    .on_click(cx.listener(|this, _, window, cx| {
                        if this.confirming && !this.restore_only && !this.just_restored {
                            this.confirming = false;
                            cx.notify();
                        } else {
                            window.close_dialog(cx);
                        }
                    })),
            )
            .when(!self.confirming && !restored, |footer| {
                footer.child(
                    kit::icon_button(
                        "checkpoint-refresh",
                        "RefreshCw",
                        pick(locale, "Atualizar comparação", "Refresh comparison"),
                        theme,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.load(cx);
                        cx.notify();
                    })),
                )
            })
            .when(can_undo, |footer| footer.child(self.render_undo(locale, restored, blocked, cx)))
            .when(can_restore, |footer| footer.child(self.render_restore(locale, blocked, cx)))
    }

    pub(super) fn render_undo(&self, locale: &str, restored: bool, blocked: bool, cx: &mut Context<Self>) -> Button {
        Button::new("checkpoint-undo")
            .small()
            .outline()
            .disabled(self.working || blocked)
            .label(if restored {
                pick(locale, "Desfazer", "Undo")
            } else {
                pick(locale, "Desfazer restauração", "Undo restore")
            })
            .on_click(cx.listener(|this, _, window, cx| this.restore(true, window, cx)))
    }

    pub(super) fn render_restore(&self, locale: &str, blocked: bool, cx: &mut Context<Self>) -> Button {
        let label = if self.confirming {
            pick(locale, "Restaurar", "Restore")
        } else {
            pick(locale, "Restaurar checkpoint…", "Restore checkpoint…")
        };
        Button::new("checkpoint-restore")
            .small()
            .when(self.confirming, |button| button.primary())
            .disabled(self.working || (blocked && self.confirming))
            .label(label)
            .on_click(cx.listener(|this, _, window, cx| {
                if this.confirming {
                    this.restore(false, window, cx);
                } else {
                    this.confirming = true;
                    cx.notify();
                }
            }))
    }
}
