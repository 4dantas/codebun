use crate::screens::settings::ui::{SelectOptions, SettingsRequest};
use super::*;
use crate::design::agents::Agents;

const CODEX_IMAGE: &str = "localhost/codebun-codex:1";

fn distinct_providers(engines: &Value) -> Vec<&str> {
    let mut providers = Vec::new();
    for engine in engines.as_array().into_iter().flatten().filter_map(Value::as_str) {
        let provider = engine.split_once('@').map_or(engine, |(provider, _)| provider);
        if !providers.contains(&provider) {
            providers.push(provider);
        }
    }
    providers
}

impl ConfigureEnvironmentDialog {
    pub(in crate::screens::orchestrator::execution) fn inspect_manual(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.executor.manual_engine.is_empty() {
            return;
        }
        let mut input = json!({
            "engine": self.executor.manual_engine,
            "localSetup": self.executor.context["localSetupFor"].is_string(),
        });
        if let Some(target) = self.executor.context.get("target") {
            input["target"] = target.clone();
        }
        self.request_executor("inspectLocalExecutor", input, window, cx);
    }

    pub(in crate::screens::orchestrator::execution) fn save_executor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.executor.can_save() {
            return;
        }
        let mut context = self.executor.context.clone();
        context["engine"] = json!(self.executor.manual_engine);
        let mut input = json!({ "context": context, "choices": self.executor.choices });
        if let Some(revision) = self.executor.manual_report.get("revision") {
            input["revision"] = revision.clone();
        }
        self.request_executor("saveLocalExecutor", input, window, cx);
    }

    pub(in crate::screens::orchestrator::execution) fn prepare_codex(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.executor.is_pending {
            return;
        }
        let revision = self.executor.revision;
        self.executor.is_pending = true;
        self.executor.is_building = true;
        self.executor.build_failed = false;
        let mut input = json!({
            "engine": self.executor.manual_engine,
            "localSetup": self.executor.context["localSetupFor"].is_string(),
        });
        if let Some(target) = self.executor.context.get("target") {
            input["target"] = target.clone();
        }
        ui::request(
            SettingsRequest { model: &self.model, command: "prepareCodexImage", input },
            window,
            cx,
            move |dialog, answer, window, cx| {
                if dialog.executor.revision != revision {
                    return;
                }
                dialog.executor.is_pending = false;
                dialog.executor.is_building = false;
                dialog.executor.build_failed = answer.is_err();
                if let Err(error) = answer {
                    ui::toast_error(error, window, cx);
                } else {
                    dialog.inspect_manual(window, cx);
                }
            },
        );
        cx.notify();
    }

    pub(in crate::screens::orchestrator::execution) fn build_manual_settings(
        &self,
        agents: &Agents,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut options = vec![("".into(), pick(locale, "Selecionar", "Select").into())];
        let available = &self.model.read(cx).store.snapshot["availability"]["agents"];
        options.extend(
            distinct_providers(available)
                .into_iter()
                .filter(|engine| !self.executor.contains("installed", engine))
                .map(|engine| (engine.to_owned().into(), agents.product_label(engine))),
        );
        let select = ui::pick_handler(|dialog: &mut Self, engine, window, cx| {
            dialog.executor.manual_engine = engine.to_string();
            dialog.executor.manual_report = Value::Null;
            dialog.executor.choices = Value::Null;
            dialog.inspect_manual(window, cx);
            cx.notify();
        });
        let title = pick(locale, "Usar imagem própria", "Use a custom image");
        let status = self.executor.manual_report["status"].as_str().unwrap_or_default();
        let is_pending = self.executor.is_pending;
        div()
            .flex()
            .flex_col()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.))
                    .px(px(12.))
                    .py(px(10.))
                    .child(div().font_weight(FontWeight::MEDIUM).text_size(theme.text_sm.size).child(title))
                    .child(ui::select(
                        SelectOptions {
                            id: "manual-image-agent",
                            options,
                            selected_key: &self.executor.manual_engine,
                            is_disabled: is_pending,
                        },
                        select,
                        cx,
                    )),
            )
            .when(!is_pending && status == "missing", |section| {
                section.child(self.build_manual_form(locale, theme, cx))
            })
            .when(!is_pending && !matches!(status, "" | "missing"), |section| {
                section.child(ui::note(status_message(status, locale), theme).px(px(12.)).pb(px(12.)))
            })
    }

    fn build_manual_form(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let needs_codex = self.executor.manual_engine == "codex"
            && self.executor.manual_report["images"].is_array()
            && !self.executor.options("image").any(|image| image == CODEX_IMAGE);
        let save_label = if self.executor.manual_report["revision"].is_string() {
            pick(locale, "Adicionar à configuração", "Add to configuration")
        } else {
            pick(locale, "Criar configuração", "Create configuration")
        };
        let explanation = pick(
            locale,
            "Escolha apenas recursos de confiança.",
            "Only select trusted resources.",
        );
        div()
            .flex()
            .flex_col()
            .border_t_1()
            .border_color(theme.line_subtle)
            .child(ui::note(explanation, theme).px(px(12.)).pt(px(10.)))
            .children(self.executor.fields().into_iter().map(|key| self.build_resource_picker(key, locale, theme, cx)))
            .when(needs_codex, |form| form.child(self.build_prepare_image(locale, theme, cx)))
            .when(self.executor.needs_permissions(), |form| {
                form.child(ui::note(status_message("permissions", locale), theme).text_color(theme.warning).px(px(12.)).pt(px(10.)))
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .p(px(12.))
                    .gap(px(10.))
                    .child(
                        ui::primary("executor-create", save_label)
                            .disabled(!self.executor.can_save())
                            .on_click(cx.listener(|dialog, _, window, cx| dialog.save_executor(window, cx))),
                    ),
            )
    }

    fn build_resource_picker(&self, key: &'static str, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (label, hint) = self.executor.field_text(key, locale);
        let mut options = vec![("".into(), pick(locale, "Selecionar", "Select").into())];
        options.extend(self.executor.options(key).map(|name| (name.to_owned().into(), name.to_owned().into())));
        let selected = self.executor.choices[key].as_str().unwrap_or_default();
        let on_pick = ui::pick_handler(move |dialog: &mut Self, choice, _, cx| {
            dialog.executor.choices[key] = json!(choice.as_ref());
            cx.notify();
        });
        let row = div()
            .flex()
            .items_center()
            .justify_between()
            .flex_wrap()
            .gap(px(10.))
            .px(px(12.))
            .py(px(8.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex_1()
                    .min_w(px(140.))
                    .child(div().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(label))
                    .child(ui::note(hint, theme)),
            );
        if options.len() == 1 {
            return row.child(ui::note(pick(locale, "Sem opções", "No options available"), theme).text_color(theme.warning));
        }
        row.child(ui::select(
            SelectOptions { id: key, options, selected_key: selected, is_disabled: self.executor.is_pending },
            on_pick,
            cx,
        ))
    }

    fn build_prepare_image(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let description = if self.executor.build_failed {
            pick(
                locale,
                "Falha ao criar a imagem. Confira o Podman e a conexão com a Internet e tente de novo.",
                "Image build failed. Check Podman and your internet connection, then try again.",
            )
        } else {
            pick(
                locale,
                "O Podman vai baixar as dependências do Codex. Depois, selecione localhost/codebun-codex:1.",
                "Podman will download Codex dependencies. Then select localhost/codebun-codex:1.",
            )
        };
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(10.))
            .px(px(12.))
            .pt(px(10.))
            .child(
                div()
                    .flex_1()
                    .min_w(px(150.))
                    .child(ui::note(description, theme).when(self.executor.build_failed, |note| note.text_color(theme.warning))),
            )
            .child(
                ui::button_with_icon("prepare-codex-image", "Wrench", pick(locale, "Criar imagem do Codex", "Build Codex image"))
                    .disabled(self.executor.is_pending)
                    .on_click(cx.listener(|dialog, _, window, cx| dialog.prepare_codex(window, cx))),
            )
    }
}

impl ExecutorSetup {
    fn fields(&self) -> Vec<&'static str> {
        ["runtime", "image", "network", "secret"]
            .into_iter()
            .filter(|key| self.manual_report[format!("{key}s")].is_array())
            .collect()
    }

    fn options(&self, field: &str) -> impl Iterator<Item = &str> {
        self.manual_report[format!("{field}s")]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
    }

    pub(in crate::screens::orchestrator::execution) fn reconcile_choices(&mut self) {
        if self.manual_report["status"] != "missing" {
            return;
        }
        let mut selections = json!({});
        for key in self.fields() {
            if self.options(key).any(|option| self.choices[key] == option) {
                selections[key] = self.choices[key].clone();
            }
        }
        self.choices = selections;
    }

    fn needs_permissions(&self) -> bool {
        self.choices["image"] == CODEX_IMAGE && (self.context["credentials"] != true || self.context["internet"] != true)
    }

    pub(in crate::screens::orchestrator::execution) fn can_save(&self) -> bool {
        let fields = self.fields();
        let can_configure_manually = !self.is_pending && self.manual_report["status"] == "missing" && !self.needs_permissions();
        can_configure_manually
            && !fields.is_empty()
            && fields.iter().all(|field| self.options(field).any(|option| self.choices[field] == option))
    }

    fn field_text(&self, key: &str, locale: &str) -> (&'static str, &'static str) {
        match key {
            "runtime" => (
                "Runtime",
                pick(
                    locale,
                    "krun usa uma máquina virtual. crun compartilha o kernel deste computador.",
                    "krun uses a virtual machine. crun shares this computer’s kernel.",
                ),
            ),
            "image" => (
                pick(locale, "Imagem local", "Local image"),
                pick(
                    locale,
                    "A imagem recebe o pedido e os arquivos do projeto. Ela precisa ser compatível com o CodeBun.",
                    "The image receives your prompt and project files. It must support CodeBun.",
                ),
            ),
            "network" => (
                self.network_label(locale),
                pick(
                    locale,
                    "Escolha uma rede com essas restrições já aplicadas pelo administrador.",
                    "Choose a network where the administrator already enforces these restrictions.",
                ),
            ),
            _ => (
                pick(locale, "Segredo do Podman", "Podman secret"),
                pick(
                    locale,
                    "A imagem poderá ler a chave. Crie um segredo dedicado no Podman e clique em Verificar.",
                    "The image can read the key. Create a dedicated Podman secret and click Check.",
                ),
            ),
        }
    }

    fn network_label(&self, locale: &str) -> &'static str {
        if self.context["lan"] != true {
            return pick(locale, "Só Internet", "Internet only");
        }
        if self.context["internet"] != true {
            return pick(locale, "Só rede local", "LAN only");
        }
        pick(locale, "Internet e rede local", "Internet and LAN")
    }
}

#[cfg(test)]
mod tests {
    use super::distinct_providers;
    use serde_json::json;

    #[test]
    fn extra_accounts_share_the_custom_image_of_their_agent() {
        let available = json!(["codex", "claude@00000000000000000000000000000000", "claude", "acp:gemini"]);
        assert_eq!(distinct_providers(&available), ["codex", "claude", "acp:gemini"]);
    }
}
