use std::collections::HashMap;
use std::time::Instant;

use ashpd::desktop::Session;
use ashpd::desktop::global_shortcuts::{GlobalShortcuts, NewShortcut, Shortcut};
use futures::{FutureExt as _, StreamExt as _};
use gpui_kit::{Context, Task};

use super::{ControlPanel, PanelAction, PanelSession, PermissionKeypress, PermissionShortcut};

const ALLOW_ID: &str = "copiloto-allow-once";
const DENY_ID: &str = "copiloto-deny";
const ALLOW_TRIGGER: &str = "CTRL+Return";
const DENY_TRIGGER: &str = "CTRL+Escape";

pub(super) struct DesktopShortcuts {
    permission_id: String,
    bindings: Vec<Shortcut>,
    _listener: Task<()>,
}

fn desktop_permission(session: &PanelSession, is_main_active: bool, now: Instant) -> Option<&str> {
    if is_main_active || !session.is_enabled(PanelAction::Deny, now) {
        return None;
    }
    session.state()?.permission_id()
}

impl ControlPanel {
    pub(super) fn sync_desktop_shortcuts(&mut self, cx: &mut Context<Self>) {
        let is_main_active = self.model.read(cx).store.snapshot["mainWindowActive"] != false;
        let permission = desktop_permission(&self.session, is_main_active, Instant::now());
        if self
            .desktop_shortcuts
            .as_ref()
            .map(|desktop| desktop.permission_id.as_str())
            == permission
        {
            return;
        }
        self.desktop_shortcuts = permission.map(|permission_id| {
            DesktopShortcuts::listen(permission_id.to_owned(), self.locale(cx), cx)
        });
    }
}

impl DesktopShortcuts {
    fn listen(permission_id: String, locale: &'static str, cx: &mut Context<ControlPanel>) -> Self {
        let request = permission_id.clone();
        let listener = cx.spawn(async move |panel, cx| {
            let mut publish = |bindings| {
                let _ = panel.update(cx, |panel, cx| {
                    if let Some(desktop) = &mut panel.desktop_shortcuts
                        && desktop.permission_id == request
                    {
                        desktop.bindings = bindings;
                        cx.notify();
                    }
                });
            };
            match listen_for_decision(locale, &mut publish).await {
                Ok(Some(shortcut)) => {
                    let keypress = PermissionKeypress {
                        permission_id: request,
                        shortcut,
                    };
                    let _ = panel.update(cx, |panel, cx| panel.answer_shortcut(keypress, cx));
                }
                Ok(None) => publish(Vec::new()),
                Err(error) => {
                    eprintln!("codebun-ui: desktop permission shortcuts unavailable: {error}")
                }
            }
        });
        Self {
            permission_id,
            bindings: Vec::new(),
            _listener: listener,
        }
    }

    pub(super) fn label(&self, shortcut: PermissionShortcut) -> Option<&str> {
        let binding = self
            .bindings
            .iter()
            .find(|binding| shortcut_for_id(binding.id()) == Some(shortcut))?;
        shortcut_label(shortcut, binding.trigger_description())
    }
}

fn shortcut_label(shortcut: PermissionShortcut, description: &str) -> Option<&str> {
    let label = description.trim();
    let accelerator = label
        .split_whitespace()
        .find(|word| word.starts_with('<'))
        .unwrap_or(label);
    let normalized = accelerator
        .to_ascii_lowercase()
        .replace("<control>", "ctrl+")
        .replace("<ctrl>", "ctrl+");
    match (shortcut, normalized.as_str()) {
        (_, "") => None,
        (PermissionShortcut::Allow, "ctrl+return" | "ctrl+enter")
        | (PermissionShortcut::Deny, "ctrl+escape" | "ctrl+esc") => Some(shortcut.label()),
        _ => Some(label),
    }
}

fn shortcut_for_id(shortcut_id: &str) -> Option<PermissionShortcut> {
    match shortcut_id {
        ALLOW_ID => Some(PermissionShortcut::Allow),
        DENY_ID => Some(PermissionShortcut::Deny),
        _ => None,
    }
}

async fn connect_to_portal() -> anyhow::Result<GlobalShortcuts> {
    let connection = zbus::Connection::session().await?;
    let options = HashMap::<&str, zbus::zvariant::Value<'_>>::new();
    let _ = connection
        .call_method(
            Some("org.freedesktop.portal.Desktop"),
            "/org/freedesktop/portal/desktop",
            Some("org.freedesktop.host.portal.Registry"),
            "Register",
            &("codebun", options),
        )
        .await;
    Ok(GlobalShortcuts::with_connection(connection).await?)
}

fn shortcut_choices(locale: &str) -> [NewShortcut; 2] {
    let choice = |identifier: &'static str, action: PanelAction, trigger: &'static str| {
        NewShortcut::new(identifier, format!("Copiloto · {}", action.label(locale)))
            .preferred_trigger(trigger)
    };
    [
        choice(ALLOW_ID, PanelAction::AllowOnce, ALLOW_TRIGGER),
        choice(DENY_ID, PanelAction::Deny, DENY_TRIGGER),
    ]
}

async fn listen_for_decision(
    locale: &str,
    publish: impl FnOnce(Vec<Shortcut>),
) -> anyhow::Result<Option<PermissionShortcut>> {
    let portal = connect_to_portal().await?;
    let session = portal.create_session(Default::default()).await?;
    let decision = wait_for_activation(&portal, &session, locale, publish).await;
    let _ = session.close().await;
    decision
}

fn match_activation<'a>(
    session_path: &str,
    activation_path: &str,
    shortcut_id: &str,
    mut registered: impl Iterator<Item = &'a str>,
) -> Option<PermissionShortcut> {
    if session_path != activation_path
        || !registered.any(|registered_id| registered_id == shortcut_id)
    {
        return None;
    }
    shortcut_for_id(shortcut_id)
}

async fn wait_for_activation(
    portal: &GlobalShortcuts,
    session: &Session<GlobalShortcuts>,
    locale: &str,
    publish: impl FnOnce(Vec<Shortcut>),
) -> anyhow::Result<Option<PermissionShortcut>> {
    let path = serde_json::to_value(session)?;
    let session_path = path
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Missing portal session path"))?;
    let choices = shortcut_choices(locale);
    let bindings = portal
        .bind_shortcuts(session, &choices, None, Default::default())
        .await?
        .response()?;
    if bindings.shortcuts().is_empty() {
        return Ok(None);
    }
    let mut activations = portal.receive_activated().await?;
    let mut closed = session.receive_closed().await?;
    publish(bindings.shortcuts().to_vec());
    loop {
        let activation = futures::select_biased! {
            _ = closed.next().fuse() => return Ok(None),
            activation = activations.next().fuse() => activation,
        };
        let Some(activation) = activation else {
            return Ok(None);
        };
        let path = activation.session_handle();
        if let Some(shortcut) = match_activation(
            session_path,
            path.as_str(),
            activation.shortcut_id(),
            bindings.shortcuts().iter().map(Shortcut::id),
        ) {
            return Ok(Some(shortcut));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::screens::computer_control::state::{ANSWER_ARMING_DELAY, read_control_state};
    use serde_json::json;

    #[test]
    fn registers_only_while_an_external_window_has_an_armed_unanswered_request() {
        let asking = |request| {
            read_control_state(
                &json!({"computerControl": {
                    "phase": "asking", "activity": "click", "permission": {"id": request}
                }}),
                "pt",
            )
        };
        let mut session = PanelSession::default();
        let shown = Instant::now();
        let armed = shown + ANSWER_ARMING_DELAY;
        session.follow(asking("first"));
        assert_eq!(desktop_permission(&session, false, armed), None);
        session.present_decision(shown);
        assert_eq!(desktop_permission(&session, false, shown), None);
        assert_eq!(desktop_permission(&session, true, armed), None);
        assert_eq!(desktop_permission(&session, false, armed), Some("first"));
        assert!(session.send(PanelAction::Allow, armed).is_some());
        assert_eq!(desktop_permission(&session, false, armed), None);
        session.follow(asking("next"));
        assert_eq!(desktop_permission(&session, false, armed), None);
        session.follow(None);
        assert_eq!(desktop_permission(&session, false, armed), None);
    }

    #[test]
    fn requires_a_bound_action_from_the_current_portal_session() {
        let press = |path, shortcut| {
            match_activation(
                "/active",
                path,
                shortcut,
                [ALLOW_ID, "unrelated"].into_iter(),
            )
        };
        assert_eq!(press("/active", ALLOW_ID), Some(PermissionShortcut::Allow));
        assert_eq!(press("/old", ALLOW_ID), None);
        assert_eq!(press("/active", DENY_ID), None);
        assert_eq!(press("/active", "unrelated"), None);
        assert_eq!(
            match_activation("/active", "/active", DENY_ID, [DENY_ID].into_iter()),
            Some(PermissionShortcut::Deny)
        );
    }

    #[test]
    fn shows_the_system_binding_and_preserves_custom_choices() {
        assert_eq!(
            shortcut_label(PermissionShortcut::Allow, "<Control>Return"),
            Some("Ctrl+Enter")
        );
        assert_eq!(
            shortcut_label(PermissionShortcut::Allow, "Pressione <Control>Return"),
            Some("Ctrl+Enter")
        );
        assert_eq!(
            shortcut_label(PermissionShortcut::Deny, "<Ctrl>Escape"),
            Some("Ctrl+Esc")
        );
        assert_eq!(
            shortcut_label(PermissionShortcut::Allow, "Super+F9"),
            Some("Super+F9")
        );
        assert_eq!(shortcut_label(PermissionShortcut::Deny, "  "), None);
    }
}
