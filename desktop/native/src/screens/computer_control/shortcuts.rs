use gpui_kit::Keystroke;
use serde::{Deserialize, Serialize};

use super::state::{ControlState, PanelAction, Phase};

pub(super) const SHORTCUT_EVENT: &str = "computerControlShortcut";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub(super) enum PermissionShortcut {
    Allow,
    Deny,
}

impl PermissionShortcut {
    pub(super) fn from_key(keystroke: &Keystroke) -> Option<Self> {
        let modifiers = keystroke.modifiers;
        if !modifiers.control || modifiers.number_of_modifiers() != 1 {
            return None;
        }
        Self::for_key(&keystroke.key)
    }

    fn for_key(key: &str) -> Option<Self> {
        match key {
            "enter" => Some(Self::Allow),
            "escape" => Some(Self::Deny),
            _ => None,
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Allow => "Ctrl+Enter",
            Self::Deny => "Ctrl+Esc",
        }
    }
}

#[derive(Default)]
pub(super) struct PermissionKeys {
    held: Option<(PermissionShortcut, bool)>,
}

impl PermissionKeys {
    pub(super) fn press(&mut self, keystroke: &Keystroke, forward: impl FnOnce(PermissionShortcut) -> bool) -> bool {
        let Some(shortcut) = PermissionShortcut::from_key(keystroke) else { return false };
        if let Some((held, captured)) = self.held && held == shortcut {
            return captured;
        }
        let captured = forward(shortcut);
        self.held = Some((shortcut, captured));
        captured
    }

    pub(super) fn release(&mut self, key: &str) {
        if self.held.is_some_and(|(held, _)| Some(held) == PermissionShortcut::for_key(key)) {
            self.held = None;
        }
    }
}

impl PanelAction {
    pub(super) fn shortcut(self) -> Option<PermissionShortcut> {
        match self {
            Self::Allow | Self::AllowOnce => Some(PermissionShortcut::Allow),
            Self::Deny => Some(PermissionShortcut::Deny),
            _ => None,
        }
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct PermissionKeypress {
    pub permission_id: String,
    pub shortcut: PermissionShortcut,
}

impl PermissionKeypress {
    pub(super) fn action(&self, state: &ControlState) -> Option<PanelAction> {
        let Phase::Asking(prompt) = &state.phase else { return None };
        if prompt.id != self.permission_id {
            return None;
        }
        state.actions().iter().copied().find(|action| action.shortcut() == Some(self.shortcut))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::state::{ANSWER_ARMING_DELAY, PanelSession, read_control_state};
    use serde_json::json;
    use std::time::Instant;

    fn asking(activity: &str) -> ControlState {
        read_control_state(&json!({"computerControl": {
            "phase":"asking", "activity":activity, "permission":{"id":"current"}
        }}), "pt").unwrap()
    }

    #[test]
    fn permission_shortcuts_require_control_alone_and_never_grant_permanent_access() {
        let shortcut = |keys| PermissionShortcut::from_key(&Keystroke::parse(keys).unwrap());
        for unrelated in ["enter", "escape", "ctrl-z", "ctrl-shift-enter", "ctrl-alt-escape", "alt-enter"] {
            assert_eq!(shortcut(unrelated), None);
        }
        for (keys, label, is_allowed) in [("ctrl-enter", "Ctrl+Enter", true), ("ctrl-escape", "Ctrl+Esc", false)] {
            let shortcut = shortcut(keys).unwrap();
            assert_eq!(shortcut.label(), label);
            let keypress = PermissionKeypress { permission_id: "current".into(), shortcut };
            for activity in ["activation", "click", "key"] {
                let state = asking(activity);
                let action = keypress.action(&state).unwrap();
                let mut panel = PanelSession::default();
                let now = Instant::now();
                panel.follow(Some(state));
                panel.present_decision(now);
                assert!(panel.send(action, now).is_none());
                let armed = now + ANSWER_ARMING_DELAY;
                assert_eq!(panel.send(action, armed), Some(("computerControlAnswer",
                    json!({"id":"current","allow":is_allowed,"always":false}))));
                assert!(panel.send(action, armed).is_none());
            }
        }
        assert!(PanelAction::AllowAlways.shortcut().is_none());
    }

    #[test]
    fn holding_a_key_cannot_confirm_a_later_prompt_or_repeat_a_decision() {
        let mut keys = PermissionKeys::default();
        let enter = Keystroke::parse("ctrl-enter").unwrap();
        assert!(!keys.press(&enter, |_| false));
        assert!(!keys.press(&enter, |_| panic!("repeated after sending a message")));
        keys.release("enter");
        assert!(keys.press(&enter, |_| true));
        keys.release("escape");
        assert!(keys.press(&enter, |_| panic!("repeated after answering")));
        keys.release("enter");
        assert!(!keys.press(&enter, |_| false));
    }

    #[test]
    fn stale_and_unrelated_shortcuts_cannot_answer_another_question() {
        let keypress = PermissionKeypress { permission_id: "previous".into(), shortcut: PermissionShortcut::Allow };
        let mut state = asking("activation");
        assert_eq!(keypress.action(&state), None);
        state.phase = Phase::Active;
        assert_eq!(keypress.action(&state), None);
    }
}
