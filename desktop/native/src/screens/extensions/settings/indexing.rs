use super::*;

impl ExtensionsScreen {
    pub(super) fn lightpanda(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).children(self.failure(ManagedToolKind::Browser, theme, cx));
        match self.installation(ManagedToolKind::Browser, theme, cx) {
            Some(rows) => body = body.child(rows),
            None if self.browser.failure.is_empty() => body = body.child(ui::skeleton(None, 64.)),
            None => {}
        }
        let status = self.browser.status.clone().unwrap_or_default();
        if self.browser.state() == "ready" {
            body = body.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(ui::line(pick(&locale, "Telemetria desligada", "Telemetry off"), theme.subtle, theme))
                    .child(ui::info_hint(
                        "lightpanda-telemetry",
                        pick(
                            &locale,
                            "A telemetria do Lightpanda fica desligada nas sessões do CodeBun.",
                            "Lightpanda telemetry stays off in CodeBun sessions.",
                        ),
                        theme,
                    )),
            );
            if let Some(code) = status.pointer("/error/code").and_then(Value::as_str) {
                body = body.child(ui::line(error_text(ManagedToolKind::Browser, code, &locale), theme.error, theme));
            }
        }
        body.children(status.pointer("/error/detail").and_then(Value::as_str).map(|detail| {
            ui::line(detail.to_owned(), theme.subtle, theme).font_family(theme.mono.clone())
        }))
    }

    pub(super) fn codegraph(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut body = div().flex().flex_col().gap(px(12.)).children(self.failure(ManagedToolKind::Graph, theme, cx));
        match self.installation(ManagedToolKind::Graph, theme, cx) {
            Some(rows) => body = body.child(rows),
            None if self.graph.failure.is_empty() => body = body.child(ui::skeleton(None, 64.)),
            None => {}
        }
        let status = self.graph.status.clone();
        body = body.children(status.as_ref().and_then(|status| graph_issue(&status["error"], &locale, theme)));

        body.child(self.folder_index(status, theme, cx))
    }

    pub(super) fn folder_index(&self, status: Option<Value>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let mut index =
            div().mt(px(4.)).pt(px(16.)).border_t_1().border_color(theme.line_subtle).flex().flex_col().gap(px(8.)).child(
                div().font_weight(FontWeight::MEDIUM).child(pick(&locale, "Índice da pasta ativa", "Active folder index")),
            );
        let note = |text: &'static str, color: Hsla| div().text_color(color).child(text);
        let root = self.shown.root.clone();
        if let Some((_, path, _)) = &root {
            index = index.child(ui::line(abbreviate_home_dir(path), theme.muted, theme).font_family(theme.mono.clone()));
        }
        match &root {
            None => index.child(note(
                pick(&locale, "Abra um projeto para indexar uma pasta.", "Open a project to index a folder."),
                theme.muted,
            )),
            Some((_, _, false)) => index.child(note(
                pick(
                    &locale,
                    "Esta pasta está indisponível. Selecione uma pasta acessível no projeto.",
                    "This folder is unavailable. Select an accessible folder in the project.",
                ),
                theme.warning,
            )),
            _ if self.graph.state() != "ready" => index.child(note(
                match status {
                    Some(_) => {
                        pick(&locale, "Instale o CodeGraph para indexar esta pasta.", "Install CodeGraph to index this folder.")
                    }
                    None => pick(&locale, "Verificando…", "Checking…"),
                },
                theme.muted,
            )),
            _ => self.append_ready_index(index, status, theme, cx),
        }
    }

    pub(super) fn append_ready_index(&self, index: Div, status: Option<Value>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let project = status.as_ref().map(|status| status["project"].clone()).filter(Value::is_object);
        let state = self.graph.index_state().to_owned();
        let rebuild = project.as_ref().is_some_and(|project| !project["rebuild"].is_null() && project["rebuild"] != false);
        let (label, tone) = match state.as_str() {
            _ if rebuild && state != "indexing" => {
                (pick(&locale, "Índice incompleto", "Incomplete index"), Tone::Warning)
            }
            "absent" => (pick(&locale, "Não indexada", "Not indexed"), Tone::Neutral),
            "indexing" => (pick(&locale, "Indexando…", "Indexing…"), Tone::Info),
            "ready" => (pick(&locale, "Índice pronto", "Index ready"), Tone::Success),
            "error" => (pick(&locale, "Falha no índice", "Index failed"), Tone::Warning),
            _ => (pick(&locale, "Verificando…", "Checking…"), Tone::Neutral),
        };
        let mut strip = div().flex().items_center().gap(px(12.)).child(ui::badge(label, tone, theme));
        strip = strip.children(self.index_button(IndexAction { state: &state, project: project.as_ref(), rebuild }, theme, cx));
        let hint = if rebuild {
            pick(
                &locale,
                "Este índice precisa ser reconstruído. Ao terminar, reabra as sessões que estavam usando o CodeGraph.",
                "This index needs to be rebuilt. Afterwards, reopen any sessions that were using CodeGraph.",
            )
        } else {
            pick(
                &locale,
                "Crie o índice quando quiser. Use Atualizar índice sempre que precisar sincronizar o código.",
                "Create the index when you choose. Use Update index whenever you need to sync the code.",
            )
        };
        if !rebuild {
            strip = strip.child(ui::info_hint("index-hint", hint, theme));
        }
        index
            .child(strip)
            .children(project.as_ref().and_then(|project| graph_issue(&project["error"], &locale, theme)))
            .when(!self.graph.index_failure.is_empty(), |this| {
                this.child(div().text_color(theme.error).child(self.graph.index_failure.clone()))
            })
            .when(rebuild, |this| this.child(ui::line(hint, theme.subtle, theme)))
    }

    pub(super) fn index_button(
        &self,
        IndexAction { state, project, rebuild }: IndexAction<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement + use<>> {
        let locale = self.shown.locale.clone();
        let busy = self.graph.pending.is_some() || self.graph.index_pending.is_some();
        if state == "indexing" {
            return Some(
                ui::button(
                    "index",
                    pick(&locale, "Cancelar indexação", "Cancel indexing"),
                    ButtonStyle {
                        variant: Variant::Secondary,
                        is_small: false,
                        is_disabled: self.graph.pending.is_some(),
                        theme,
                    },
                    cx.listener(|this, event: &ClickEvent, _, cx| {
                        if event.click_count() <= 1 {
                            this.index(Index::Cancel, cx);
                        }
                    }),
                )
                .into_any_element(),
            );
        }
        let project = project.filter(|project| project.pointer("/error/code") != Some(&json!("root")))?;
        let retry = !self.graph.index_failure.is_empty() || project["error"].is_object() || state == "error";
        let verb = match () {
            _ if rebuild => pick(&locale, "Recuperar índice", "Rebuild index"),
            _ if retry => pick(&locale, "Tentar de novo", "Try again"),
            _ if state == "ready" => pick(&locale, "Atualizar índice", "Update index"),
            _ => pick(&locale, "Indexar pasta", "Index folder"),
        };
        Some(
            ui::button(
                "index",
                verb,
                ButtonStyle { variant: Variant::Secondary, is_small: false, is_disabled: busy, theme },
                cx.listener(|this, _, _, cx| this.index(Index::Initialize, cx)),
            )
            .into_any_element(),
        )
    }
}

pub(super) fn graph_issue(issue: &Value, locale: &str, theme: &Theme) -> Option<Div> {
    let code = issue["code"].as_str()?;
    let color = if code == "cancelled" { theme.muted } else { theme.error };
    Some(
        div()
            .child(div().text_color(color).child(error_text(ManagedToolKind::Graph, code, locale)))
            .children(issue["detail"].as_str().map(|detail| {
                ui::line(detail.to_owned(), theme.muted, theme).font_family(theme.mono.clone())
            })),
    )
}
