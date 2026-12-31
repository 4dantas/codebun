use super::*;
use gpui_kit::component::button::ButtonVariants as _;

const DELEGATE_FAILURE: &str = "[codebun:executor:delegate] ";

#[derive(Debug, PartialEq)]
enum SetupIssue {
    Configuration,
    Image,
    Network,
    Credentials,
    ProviderKey,
    OpenCodeModel,
    Podman,
    Remote,
    Unreachable,
}

fn setup_issue(row: &Message) -> Option<SetupIssue> {
    if !blocks::is_notice(row) {
        return None;
    }
    let text = row.text.strip_prefix(DELEGATE_FAILURE).unwrap_or(&row.text);
    let is_network_unavailable =
        text == "Execução isolada: conexão protegida indisponível" || text.starts_with("Recurso Podman indisponível (network ");
    if text.starts_with("Execução isolada não configurada: ")
        || text.split_once(" inválido: ").is_some_and(|(path, _)| path.ends_with("/executor.json") || path.ends_with("\\executor.json"))
    {
        Some(SetupIssue::Configuration)
    } else if text.starts_with("Execução isolada: nenhuma imagem confiável configurada") {
        Some(SetupIssue::Image)
    } else if text == "Execução isolada: credenciais negadas; o provedor recusou a chave" {
        Some(SetupIssue::ProviderKey)
    } else if text == "Execução isolada: selecione um modelo opencode/<modelo>" {
        Some(SetupIssue::OpenCodeModel)
    } else if text.starts_with("Execução isolada: credenciais negadas")
        || text.starts_with("Recurso Podman indisponível (secret ")
    {
        Some(SetupIssue::Credentials)
    } else if is_network_unavailable
        || text.starts_with("Execução isolada: internet negada;")
        || text.starts_with("Execução isolada: LAN negada;")
        || text.starts_with("Execução isolada: internet e LAN negadas;")
    {
        Some(SetupIssue::Network)
    } else if text == "Execução isolada: Podman indisponível"
        || text.starts_with("Execução isolada falhou (krun, código 125).")
        || text.starts_with("Execução isolada falhou (crun, código 125).")
    {
        Some(SetupIssue::Podman)
    } else if text == "Execução isolada: máquina indisponível" {
        Some(SetupIssue::Unreachable)
    } else if text == "Remote isolated execution failed (HTTP 404)" {
        Some(SetupIssue::Remote)
    } else {
        None
    }
}

impl SetupIssue {
    fn guidance(&self, locale: &str) -> &'static str {
        match self {
            Self::Configuration => pick(locale,
                "O CodeBun não conseguiu ler a configuração local. Prepare o executor ou escolha outra máquina e reenvie a mensagem.",
                "CodeBun could not read the local configuration. Set up the executor or choose another machine, then resend your message."),
            Self::Image => pick(locale,
                "Inclua este agente no ambiente isolado e instale a seleção antes de reenviar a mensagem.",
                "Add this agent to the isolated environment and install the selection before resending."),
            Self::Network => pick(locale,
                "A rede solicitada não está disponível. Confira a rede do Podman e as permissões de isolamento.",
                "The requested network is unavailable. Check the Podman network and isolation permissions."),
            Self::ProviderKey => pick(locale,
                "O provedor recusou o acesso. Entre novamente na conta no ambiente isolado.",
                "The provider rejected access. Sign in again in the isolated environment."),
            Self::OpenCodeModel => pick(locale,
                "Escolha um modelo opencode/<modelo> no seletor da conversa e reenvie a mensagem.",
                "Choose an opencode/<model> model in the chat selector and resend your message."),
            Self::Credentials => pick(locale,
                "Confira as permissões do projeto e entre na conta do agente no ambiente isolado.",
                "Check project permissions and sign in to the agent account in the isolated environment."),
            Self::Podman => pick(locale,
                "O Podman não conseguiu iniciar o ambiente. Verifique o runtime e a imagem local.",
                "Podman could not start the environment. Check the runtime and local image."),
            Self::Unreachable => pick(locale,
                "Teste a conexão em Ambientes ou escolha outra máquina.",
                "Test the connection under Environments or choose another machine."),
            Self::Remote => pick(locale,
                "A máquina escolhida não oferece execução isolada. Configure o executor nela ou escolha outra máquina.",
                "The selected machine does not offer isolated execution. Set up its executor or choose another machine."),
        }
    }
}

impl BlockView {
    pub(super) fn execution_notice(&self, row: &Message, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let issue = setup_issue(row)?;
        let locale = self.props.locale;
        let title = pick(locale, "A execução isolada precisa de ajustes", "Isolated execution needs attention");
        let heading = div().flex().items_center().gap(px(10.))
            .child(kit::icon("TriangleAlert", theme.icon.md, theme.warning))
            .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(title))
            .child(time(&row.recorded_at, locale, theme));
        let card = kit::panel(theme).border_color(theme.warning.opacity(0.35)).p(px(16.)).gap(px(10.))
            .child(heading)
            .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(issue.guidance(locale)))
            .child(self.setup_actions(row, cx))
            .when(self.open == Some(true), |card| card.child(
                div().border_t_1().border_color(theme.line_subtle).pt(px(10.)).font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.muted).child(row.text.trim_start_matches(DELEGATE_FAILURE).to_owned())
            ));
        Some(card.into_any_element())
    }

    fn setup_actions(&self, row: &Message, cx: &mut Context<Self>) -> Div {
        let locale = self.props.locale;
        let expanded = self.open == Some(true);
        let details = if expanded {
            pick(locale, "Ocultar detalhes", "Hide details")
        } else {
            pick(locale, "Ver detalhes", "Show details")
        };
        let configure = kit::small_button("execution-settings", pick(locale, "Configurar execução", "Configure execution")).primary()
            .on_click(cx.listener(move |view, _, _, cx| {
                crate::shell::open_settings(&view.model, "execution", cx);
            }));
        let toggle = kit::small_button("execution-details", details).ghost()
            .on_click(cx.listener(move |view, _, _, cx| {
                view.open = Some(!expanded);
                view.changed(cx);
            }));
        let mut actions = div().flex().flex_wrap().items_center().gap(px(8.)).child(configure);
        if !row.text.starts_with(DELEGATE_FAILURE) && let Some(prompt) = self.model.read(cx).store.rows.iter().rev()
            .find(|entry| entry.id < row.id && entry.conversation_id == row.conversation_id
                && entry.role == "user" && entry.sender.is_none())
        {
            let draft = crate::conversation::agent::context::message_draft(&prompt.text, &prompt.mentions);
            actions = actions.child(kit::small_button("executor-restore", pick(locale, "Recuperar texto", "Restore text"))
                .on_click(cx.listener(move |view, _, _, cx| {
                    view.model.update(cx, |_, cx| cx.emit(crate::host::model::ModelEvent::Other(
                        "restoreDraft".into(), draft.clone())));
                })));
        }
        actions.child(toggle)
    }
}

#[cfg(test)]
mod tests {
    use super::{Message, SetupIssue, setup_issue};

    fn notice(text: &str) -> Message {
        serde_json::from_value(serde_json::json!({
            "id": 1, "role": "system", "actorId": "principal:c", "conversationId": "c", "text": text, "at": "",
        })).unwrap()
    }

    #[test]
    fn only_configuration_notices_show_actions() {
        let mut message = notice("Execução isolada não configurada: não foi possível ler /home/ana/.config/codebun/executor.json");
        assert_eq!(setup_issue(&message), Some(SetupIssue::Configuration));
        for role in ["user", "assistant", "tool", "activity"] {
            message.role = role.into();
            assert_eq!(setup_issue(&message), None);
        }
        message.role = "system".into();
        message.sender = Some(serde_json::json!({"id":"delegate"}));
        assert_eq!(setup_issue(&message), None);
        for text in ["Execução isolada: tempo limite excedido", "Execução isolada falhou (crun, código 1).", "Aviso: Execução isolada não configurada: teste"] {
            assert_eq!(setup_issue(&notice(text)), None);
        }
    }

    #[test]
    fn setup_guidance_matches_the_missing_resource() {
        for (text, issue) in [
            ("/example/executor.json inválido: esperado um objeto JSON", SetupIssue::Configuration),
            ("Execução isolada: credenciais negadas; nenhum secret Podman liberado", SetupIssue::Credentials),
            ("Execução isolada: internet negada; o administrador precisa definir \"internetNetwork\" em executor.json", SetupIssue::Network),
            ("Recurso Podman indisponível (network custom)", SetupIssue::Network),
            ("[codebun:executor:delegate] Execução isolada: conexão protegida indisponível", SetupIssue::Network),
            ("Execução isolada: credenciais negadas; o provedor recusou a chave", SetupIssue::ProviderKey),
            ("Execução isolada: selecione um modelo opencode/<modelo>", SetupIssue::OpenCodeModel),
            ("[codebun:executor:delegate] Execução isolada: credenciais negadas; confira o cofre do sistema", SetupIssue::Credentials),
            ("Execução isolada: nenhuma imagem confiável configurada para \"codex\"", SetupIssue::Image),
            ("Execução isolada: Podman indisponível", SetupIssue::Podman),
            ("Execução isolada falhou (crun, código 125).", SetupIssue::Podman),
            ("Remote isolated execution failed (HTTP 404)", SetupIssue::Remote),
            ("[codebun:executor:delegate] Execução isolada: máquina indisponível", SetupIssue::Unreachable),
        ] {
            assert_eq!(setup_issue(&notice(text)), Some(issue));
        }
    }
}
