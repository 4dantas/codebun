use super::*;

const REMOTE_PERMISSIONS: [&str; 2] = ["internet", "credentials"];

impl ExecutionPage<'_> {
    pub(super) fn missing_remote_permission(&self) -> Option<&'static str> {
        REMOTE_PERMISSIONS.into_iter().find(|field| self.settings["effective"][*field] != true)
    }

    pub(super) fn permission_notice(
        &self,
        field: &'static str,
        on_grant: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Div {
        let (locale, theme) = (self.locale, self.theme);
        let can_grant = local::automatic::can_grant_permission(self.settings, self.scope, field);
        let explanation = if can_grant {
            pick(locale, "Máquinas SSH precisam de Internet e Credenciais.", "SSH machines need Internet and Credentials.")
        } else {
            pick(locale, "Outro nível bloqueia Internet ou Credenciais. Ajuste em Limites.",
                "Another level blocks Internet or Credentials. Change it under Limits.")
        };
        let label = if field == "internet" {
            pick(locale, "Permitir Internet", "Allow Internet")
        } else {
            pick(locale, "Permitir Credenciais", "Allow Credentials")
        };
        cards::notice_banner(theme.warning, theme)
            .child(kit::icon("TriangleAlert", theme.icon.md, theme.warning))
            .child(ui::note(explanation, theme).flex_1().min_w(px(180.)).text_color(theme.fg))
            .when(can_grant, |banner| {
                banner.child(
                    ui::button_with_icon("execution-grant", "ShieldCheck", label)
                        .disabled(self.is_saving)
                        .on_click(on_grant),
                )
            })
    }
}
