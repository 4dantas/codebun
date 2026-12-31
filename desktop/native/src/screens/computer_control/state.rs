use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::screens::permission_mode::{AutomaticPermissions, PermissionChoice};

pub(super) const ANSWER_ARMING_DELAY: Duration = Duration::from_millis(600);
const MILLISECONDS_PER_SECOND: u64 = 1000;

pub(super) use crate::design::format::now_in_milliseconds as read_clock;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct PermissionPrompt {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub operation: Vec<(&'static str, String)>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Phase {
    Announcing(String),
    Starting,
    Active,
    Paused,
    Asking(PermissionPrompt),
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct ControlState {
    pub phase: Phase,
    pub automatic: Option<AutomaticPermissions>,
    pub agent: String,
    pub engine: String,
    pub purpose: String,
    pub activity: String,
    pub activity_detail: String,
    pub screen: Option<u64>,
    pub is_held: bool,
    pub shares_desktop: bool,
    pub is_waiting_for_person: bool,
    pub continues_at: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum PanelAction {
    Pause,
    KeepPaused,
    Resume,
    Stop,
    Deny,
    Allow,
    AllowOnce,
    AllowAlways,
    Enable(PermissionChoice),
    Manual,
}

fn text_field(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

fn read_permission(permission: &Value, locale: &str) -> Option<PermissionPrompt> {
    let id = permission["id"].as_str()?.to_owned();
    let operation = [
        ("command", pick(locale, "Texto", "Text")),
        ("file", pick(locale, "Arquivo", "File")),
        ("directory", pick(locale, "Diretório", "Directory")),
        ("scope", pick(locale, "Escopo", "Scope")),
    ]
    .into_iter()
    .filter_map(|(key, label)| {
        let content = permission["operation"][key].as_str().filter(|content| !content.is_empty())?;
        Some((label, content.to_owned()))
    })
    .collect();
    Some(PermissionPrompt { id, title: text_field(permission, "title"), detail: text_field(permission, "detail"), operation })
}

pub(super) fn read_control_state(snapshot: &Value, locale: &str) -> Option<ControlState> {
    let control = snapshot.get("computerControl").filter(|control| control.is_object())?;
    let phase = match control["phase"].as_str() {
        Some("starting") => control["noticeId"].as_str().filter(|id| !id.is_empty())
            .map_or(Phase::Starting, |id| Phase::Announcing(id.to_owned())),
        Some("paused") => Phase::Paused,
        Some("asking") => read_permission(&control["permission"], locale).map_or(Phase::Active, Phase::Asking),
        _ => Phase::Active,
    };
    Some(ControlState {
        phase,
        automatic: AutomaticPermissions::read(control),
        agent: text_field(control, "agent"),
        engine: text_field(control, "engine"),
        purpose: text_field(control, "purpose"),
        activity: text_field(control, "activity"),
        activity_detail: text_field(control, "activityDetail"),
        screen: control["screen"].as_u64(),
        is_held: control["isHeld"].as_bool().unwrap_or(false),
        shares_desktop: control["sharesDesktop"].as_bool().unwrap_or(false),
        is_waiting_for_person: control["isWaitingForPerson"].as_bool().unwrap_or(false),
        continues_at: control["continuesAt"].as_u64(),
    })
}

impl ControlState {
    fn step_label(&self, locale: &str) -> String {
        let (detailed, plain) = match self.activity.as_str() {
            "click" => (pick(locale, "Clicando em “{target}”", "Clicking “{target}”"), pick(locale, "Clicando", "Clicking")),
            "drag" => (pick(locale, "Arrastando “{target}”", "Dragging “{target}”"), pick(locale, "Arrastando", "Dragging")),
            "scroll" => (pick(locale, "Rolando “{target}”", "Scrolling “{target}”"), pick(locale, "Rolando", "Scrolling")),
            "text" => (pick(locale, "Digitando “{target}”", "Typing “{target}”"), pick(locale, "Digitando", "Typing")),
            "key" => (pick(locale, "Pressionando {target}", "Pressing {target}"), pick(locale, "Atalho", "Keyboard shortcut")),
            "point" => (pick(locale, "Apontando para “{target}”", "Pointing at “{target}”"), pick(locale, "Apontando", "Pointing")),
            "wait" => return pick(locale, "Aguardando", "Waiting").to_owned(),
            _ => return self.viewing_label(locale),
        };
        if self.activity_detail.is_empty() {
            return plain.to_owned();
        }
        detailed.replace("{target}", &self.activity_detail.replace('\n', " "))
    }

    fn viewing_label(&self, locale: &str) -> String {
        match self.screen {
            Some(screen) => pick(locale, "Vendo a tela {screen}", "Viewing screen {screen}").replace("{screen}", &screen.to_string()),
            None => pick(locale, "Vendo a tela", "Viewing screen").to_owned(),
        }
    }

    pub(super) fn activity_label(&self, locale: &str) -> String {
        let step = self.step_label(locale);
        match self.screen {
            Some(screen) if !matches!(self.activity.as_str(), "screenshot" | "activation" | "") => {
                pick(locale, "{step} · Tela {screen}", "{step} · Screen {screen}").replace("{step}", &step).replace("{screen}", &screen.to_string())
            }
            _ => step,
        }
    }

    pub(super) fn is_guiding(&self) -> bool {
        self.activity == "point" && matches!(self.phase, Phase::Active | Phase::Paused)
    }

    pub(super) fn is_asking_for_access(&self) -> bool {
        self.activity == "activation"
    }

    fn seconds_left(&self, clock: u64) -> Option<String> {
        let remaining = self.continues_at?.saturating_sub(clock);
        Some(remaining.div_ceil(MILLISECONDS_PER_SECOND).max(1).to_string())
    }

    pub(super) fn activity_icon(&self) -> &'static str {
        if matches!(self.phase, Phase::Paused) {
            return "Pause";
        }
        match self.activity.as_str() {
            "text" | "key" => "TextCursorInput",
            "drag" => "Hand",
            "scroll" => "ArrowDownUp",
            "wait" => "Clock",
            "screenshot" => "Eye",
            _ => "MousePointer2",
        }
    }

    pub(super) fn headline(&self, locale: &str, clock: u64) -> String {
        if self.is_guiding() {
            return self.purpose.replace('\n', " ");
        }
        let seconds = self.seconds_left(clock);
        let template = match &self.phase {
            Phase::Announcing(_) if seconds.is_some() => {
                pick(locale, "{agent} vai usar o computador em {seconds} s", "{agent} will use the computer in {seconds} s")
            }
            Phase::Announcing(_) | Phase::Starting => pick(locale, "{agent} vai usar o computador", "{agent} is about to use the computer"),
            Phase::Active => pick(locale, "{agent} está usando o computador", "{agent} is using the computer"),
            Phase::Paused if self.is_held => pick(locale, "Pausado", "Paused"),
            Phase::Paused => pick(locale, "Você está no controle", "You are in control"),
            Phase::Asking(prompt) => return prompt.title.clone(),
        };
        template.replace("{agent}", &self.agent).replace("{seconds}", &seconds.unwrap_or_default())
    }

    fn return_notice(&self, locale: &str, clock: u64) -> String {
        let seconds = self.seconds_left(clock);
        let template = match (self.is_held, &seconds) {
            (true, _) => pick(locale, "{agent} espera você retomar", "{agent} waits for you to resume"),
            (false, Some(_)) => pick(locale, "{agent} volta em {seconds} s", "{agent} resumes in {seconds} s"),
            (false, None) => pick(locale, "{agent} volta quando você parar", "{agent} resumes when you stop"),
        };
        template.replace("{agent}", &self.agent).replace("{seconds}", &seconds.unwrap_or_default())
    }

    fn purpose_line(&self) -> Option<String> {
        Some(self.purpose.replace('\n', " ")).filter(|purpose| !purpose.is_empty())
    }

    pub(super) fn summary(&self, locale: &str, clock: u64) -> Option<String> {
        if self.is_guiding() && matches!(self.phase, Phase::Active) {
            let pointing = pick(locale, "{agent} aponta para “{target}”", "{agent} is pointing at “{target}”");
            return Some(pointing.replace("{agent}", &self.agent).replace("{target}", &self.activity_detail));
        }
        match self.phase {
            Phase::Active if self.is_waiting_for_person => {
                Some(pick(locale, "Esperando você parar", "Waiting for you to pause").to_owned())
            }
            Phase::Starting if self.shares_desktop => self.purpose_line(),
            Phase::Announcing(_) | Phase::Active => self.purpose_line(),
            Phase::Paused => Some(self.return_notice(locale, clock)),
            Phase::Asking(_) => Some(pick(locale, "{agent} pede sua permissão", "{agent} asks for your permission").replace("{agent}", &self.agent)),
            Phase::Starting => Some(
                pick(locale, "Solte o mouse e o teclado para começar.", "Let go of the mouse and keyboard to begin.").to_owned(),
            ),
        }
    }

    pub(super) fn actions(&self) -> &'static [PanelAction] {
        match self.phase {
            Phase::Announcing(_) | Phase::Starting => &[PanelAction::Stop],
            Phase::Active => &[PanelAction::Pause, PanelAction::Stop],
            Phase::Paused if self.is_held => &[PanelAction::Resume, PanelAction::Stop],
            Phase::Paused => &[PanelAction::KeepPaused, PanelAction::Stop],
            Phase::Asking(_) if self.is_asking_for_access() => &[PanelAction::Deny, PanelAction::AllowOnce, PanelAction::AllowAlways],
            Phase::Asking(_) => &[PanelAction::Stop, PanelAction::Deny, PanelAction::Allow],
        }
    }

    pub(super) fn permission_choices(&self) -> &'static [PermissionChoice] {
        if !self.actions().contains(&PanelAction::Allow) { return &[]; }
        PermissionChoice::available(self.automatic)
    }

    pub(super) fn permission_id(&self) -> Option<&str> {
        match &self.phase {
            Phase::Asking(prompt) => Some(&prompt.id),
            _ => None,
        }
    }
}

impl PanelAction {
    pub(super) fn label(self, locale: &str) -> &'static str {
        match self {
            Self::Pause => pick(locale, "Pausar", "Pause"),
            Self::KeepPaused => pick(locale, "Manter pausado", "Keep paused"),
            Self::Resume => pick(locale, "Retomar", "Resume"),
            Self::Stop => pick(locale, "Encerrar", "Stop"),
            Self::Deny => pick(locale, "Negar", "Deny"),
            Self::Allow => pick(locale, "Permitir", "Allow"),
            Self::Enable(choice) => choice.label(locale),
            Self::Manual => pick(locale, "Desativar permissões automáticas", "Turn off automatic permissions"),
            Self::AllowOnce => pick(locale, "Só desta vez", "Just this time"),
            Self::AllowAlways => pick(locale, "Permitir sempre", "Always allow"),
        }
    }

    fn needs_delay(self) -> bool {
        !matches!(self, Self::Pause | Self::KeepPaused | Self::Stop | Self::Manual)
    }

    fn host_command(self, state: &ControlState) -> Option<(&'static str, Value)> {
        let set = |action: &str| Some(("computerControlSet", json!({ "action": action })));
        match self {
            Self::Pause | Self::KeepPaused => set("pause"),
            Self::Resume => set("resume"),
            Self::Stop => set("stop"),
            Self::Manual => set("manual"),
            Self::Enable(choice) => Some(("computerControlAnswer", choice.answer(state.permission_id()?))),
            Self::Deny | Self::Allow | Self::AllowOnce | Self::AllowAlways => {
                let answer = json!({ "id": state.permission_id()?, "allow": self != Self::Deny, "always": self == Self::AllowAlways });
                Some(("computerControlAnswer", answer))
            }
        }
    }
}

#[derive(PartialEq)]
enum Decision {
    Resume,
    Permission(String),
}

impl ControlState {
    fn decision(&self) -> Option<Decision> {
        match &self.phase {
            Phase::Paused if self.is_held => Some(Decision::Resume),
            Phase::Asking(prompt) => Some(Decision::Permission(prompt.id.clone())),
            _ => None,
        }
    }
}

#[derive(Default)]
pub(super) struct PanelSession {
    state: Option<ControlState>,
    presented: Option<(Decision, Instant)>,
    is_waiting_for_host: bool,
    pub permission_menu_open: bool,
}

impl PanelSession {
    pub(super) fn state(&self) -> Option<&ControlState> {
        self.state.as_ref()
    }

    pub(super) fn follow(&mut self, state: Option<ControlState>) {
        if self.state == state {
            return;
        }
        self.is_waiting_for_host = false;
        self.state = state;
        let decision = self.state.as_ref().and_then(ControlState::decision);
        if self.presented.take_if(|(shown, _)| Some(&*shown) != decision.as_ref()).is_some() {
            self.permission_menu_open = false;
        }
    }

    pub(super) fn present_decision(&mut self, now: Instant) -> bool {
        if self.presented.is_some() {
            return false;
        }
        let Some(decision) = self.state.as_ref().and_then(ControlState::decision) else { return false };
        self.presented = Some((decision, now));
        true
    }

    fn is_armed(&self, now: Instant) -> bool {
        self.presented.as_ref().is_some_and(|(_, since)| now.saturating_duration_since(*since) >= ANSWER_ARMING_DELAY)
    }

    pub(super) fn is_enabled(&self, action: PanelAction, now: Instant) -> bool {
        let is_supported = self.state.as_ref().is_some_and(|state| match action {
            PanelAction::Enable(choice) => self.permission_menu_open && state.permission_choices().contains(&choice),
            PanelAction::Manual => state.automatic.is_some(),
            _ => state.actions().contains(&action),
        });
        if !is_supported || action == PanelAction::Stop {
            return is_supported;
        }
        !self.is_waiting_for_host && (!action.needs_delay() || self.is_armed(now))
    }

    pub(super) fn send(&mut self, action: PanelAction, now: Instant) -> Option<(&'static str, Value)> {
        if !self.is_enabled(action, now) {
            return None;
        }
        let command = action.host_command(self.state.as_ref()?)?;
        self.permission_menu_open = false;
        self.is_waiting_for_host = true;
        Some(command)
    }

    pub(super) fn receive_reply(&mut self) {
        self.is_waiting_for_host = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(phase: &str) -> Value {
        json!({"computerControl": {
            "phase": phase, "agent": "Codex", "engine": "codex", "purpose": "Abrir\no editor",
            "permission": {"id": "p1", "title": "Excluir arquivo", "detail": "notas.txt", "operation": {"file": "notas.txt", "scope": ""}},
        }})
    }

    fn session(phase: &str) -> PanelSession {
        let mut session = PanelSession::default();
        session.follow(read_control_state(&snapshot(phase), "pt"));
        session
    }

    #[test]
    fn automatic_permission_requires_an_explicit_choice_on_the_armed_action() {
        check_permission_action(PermissionChoice::Automatic, "automatic", "evaluating");
    }

    #[test]
    fn bypass_requires_an_explicit_choice_on_the_armed_action() {
        check_permission_action(PermissionChoice::Bypass, "bypass", "bypass");
    }

    fn check_permission_action(choice: PermissionChoice, field: &str, status: &str) {
        let action = PanelAction::Enable(choice);
        let shown = Instant::now();
        let armed = shown + ANSWER_ARMING_DELAY;
        let mut panel = session("asking");
        panel.present_decision(shown);
        assert!(panel.send(action, armed).is_none());
        panel.permission_menu_open = true;
        assert!(panel.send(action, shown).is_none());
        assert_eq!(panel.send(action, armed), Some(("computerControlAnswer", json!({
            "id": "p1", "allow": true, (field): true,
        }))));
        assert!(!panel.permission_menu_open);
        let mut activation = snapshot("asking");
        activation["computerControl"]["activity"] = "activation".into();
        panel.follow(read_control_state(&activation, "pt"));
        panel.permission_menu_open = true;
        assert!(panel.send(action, armed).is_none());
        let mut active = snapshot("active");
        active["computerControl"]["automaticPermissions"] = status.into();
        panel.follow(read_control_state(&active, "pt"));
        assert!(!panel.permission_menu_open);
        assert_eq!(panel.send(PanelAction::Manual, armed), Some(("computerControlSet", json!({"action": "manual"}))));
    }

    #[test]
    fn a_missing_field_means_no_control() {
        for without_control in [json!({}), json!(null), json!({"computerControl": null})] {
            assert_eq!(read_control_state(&without_control, "pt"), None);
        }
    }

    #[test]
    fn announces_the_agent_and_purpose_with_stop_available_immediately() {
        let mut notice = snapshot("starting");
        notice["computerControl"]["noticeId"] = json!("new-session");
        let state = read_control_state(&notice, "pt").unwrap();
        assert_eq!(state.phase, Phase::Announcing("new-session".into()));
        assert_eq!(state.headline("pt", 0), "Codex vai usar o computador");
        assert_eq!(state.summary("pt", 0).as_deref(), Some("Abrir o editor"));
        assert_eq!(state.actions(), [PanelAction::Stop]);
        notice["computerControl"]["continuesAt"] = json!(13_000);
        let counting = read_control_state(&notice, "pt").unwrap();
        assert_eq!(counting.headline("pt", 10_000), "Codex vai usar o computador em 3 s");
        assert_eq!(counting.headline("pt", 12_100), "Codex vai usar o computador em 1 s");
        assert_eq!(counting.headline("pt", 13_500), "Codex vai usar o computador em 1 s");
        let mut panel = PanelSession::default();
        panel.follow(Some(state));
        assert!(panel.is_enabled(PanelAction::Stop, Instant::now()));
    }

    #[test]
    fn starting_offers_a_permanent_permission_and_a_critical_step_never_does() {
        let ask_for = |activity: &str| {
            let mut asking = snapshot("asking");
            asking["computerControl"]["activity"] = json!(activity);
            read_control_state(&asking, "pt").unwrap()
        };
        let start = ask_for("activation");
        assert_eq!(start.actions(), [PanelAction::Deny, PanelAction::AllowOnce, PanelAction::AllowAlways]);
        assert_eq!(ask_for("click").actions(), [PanelAction::Stop, PanelAction::Deny, PanelAction::Allow]);
        let answer = |action: PanelAction| action.host_command(&start).unwrap().1;
        assert_eq!(answer(PanelAction::Deny), json!({"id": "p1", "allow": false, "always": false}));
        assert_eq!(answer(PanelAction::AllowOnce), json!({"id": "p1", "allow": true, "always": false}));
        assert_eq!(answer(PanelAction::AllowAlways), json!({"id": "p1", "allow": true, "always": true}));
    }

    #[test]
    fn each_phase_has_its_own_texts_and_buttons() {
        let read = |phase| read_control_state(&snapshot(phase), "pt").unwrap();
        assert_eq!(read("starting").headline("pt", 0), "Codex vai usar o computador");
        assert_eq!(read("starting").summary("pt", 0).as_deref(), Some("Solte o mouse e o teclado para começar."));
        assert_eq!(read("starting").actions(), [PanelAction::Stop]);
        assert_eq!(read("active").headline("pt", 0), "Codex está usando o computador");
        assert_eq!(read("active").summary("pt", 0).as_deref(), Some("Abrir o editor"));
        assert_eq!(read("active").actions(), [PanelAction::Pause, PanelAction::Stop]);
        let asking = read("asking");
        assert_eq!(asking.headline("pt", 0), "Excluir arquivo");
        assert_eq!(asking.summary("pt", 0).as_deref(), Some("Codex pede sua permissão"));
        assert_eq!(asking.actions(), [PanelAction::Stop, PanelAction::Deny, PanelAction::Allow]);
        let Phase::Asking(prompt) = asking.phase else { panic!("not asking") };
        assert_eq!(prompt.operation, [("Arquivo", "notas.txt".to_owned())]);
    }

    #[test]
    fn sharing_the_computer_asks_for_nothing_at_the_start_and_says_when_the_agent_waits_for_a_pause() {
        let read = |snapshot: &Value| read_control_state(snapshot, "pt").unwrap();
        let mut starting = snapshot("starting");
        starting["computerControl"]["sharesDesktop"] = json!(true);
        assert_eq!(read(&starting).summary("pt", 0).as_deref(), Some("Abrir o editor"));
        let mut waiting = snapshot("active");
        waiting["computerControl"]["isWaitingForPerson"] = json!(true);
        assert_eq!(read(&waiting).summary("pt", 0).as_deref(), Some("Esperando você parar"));
        assert_eq!(read(&waiting).actions(), [PanelAction::Pause, PanelAction::Stop]);
    }

    #[test]
    fn taking_the_mouse_counts_down_to_the_return_and_pause_holds_until_resume() {
        let mut taken = snapshot("paused");
        let read = |snapshot: &Value| read_control_state(snapshot, "pt").unwrap();
        assert_eq!(read(&taken).headline("pt", 0), "Você está no controle");
        assert_eq!(read(&taken).summary("pt", 0).as_deref(), Some("Codex volta quando você parar"));
        assert_eq!(read(&taken).actions(), [PanelAction::KeepPaused, PanelAction::Stop]);
        taken["computerControl"]["continuesAt"] = json!(9_000);
        assert_eq!(read(&taken).summary("pt", 4_200).as_deref(), Some("Codex volta em 5 s"));
        assert_eq!(read(&taken).summary("pt", 8_000).as_deref(), Some("Codex volta em 1 s"));
        let keep_paused = PanelAction::KeepPaused.host_command(&read(&taken)).unwrap();
        assert_eq!(keep_paused, ("computerControlSet", json!({"action": "pause"})));
        let mut held = snapshot("paused");
        held["computerControl"]["isHeld"] = json!(true);
        assert_eq!(read(&held).headline("pt", 0), "Pausado");
        assert_eq!(read(&held).summary("pt", 0).as_deref(), Some("Codex espera você retomar"));
        assert_eq!(read(&held).actions(), [PanelAction::Resume, PanelAction::Stop]);
    }

    #[test]
    fn the_bar_names_the_step_its_target_and_the_screen() {
        let label = |activity: &str, detail: &str, screen: Value| {
            let mut active = snapshot("active");
            active["computerControl"]["activity"] = json!(activity);
            active["computerControl"]["activityDetail"] = json!(detail);
            active["computerControl"]["screen"] = screen;
            read_control_state(&active, "pt").unwrap().activity_label("pt")
        };
        assert_eq!(label("click", "Salvar", json!(null)), "Clicando em “Salvar”");
        assert_eq!(label("text", "Olá\nmundo", json!(null)), "Digitando “Olá mundo”");
        assert_eq!(label("key", "ctrl+s", json!(2)), "Pressionando ctrl+s · Tela 2");
        assert_eq!(label("point", "Entrar", json!(null)), "Apontando para “Entrar”");
        assert_eq!(label("click", "", json!(null)), "Clicando");
        assert_eq!(label("screenshot", "", json!(1)), "Vendo a tela 1");
        assert_eq!(label("wait", "", json!(null)), "Aguardando");
    }

    #[test]
    fn a_guide_step_shows_the_request_to_the_person_even_while_they_act() {
        let mut guide = snapshot("active");
        guide["computerControl"]["activity"] = json!("point");
        guide["computerControl"]["activityDetail"] = json!("Entrar");
        guide["computerControl"]["purpose"] = json!("Clique em Entrar e digite a sua senha");
        let pointing = read_control_state(&guide, "pt").unwrap();
        assert!(pointing.is_guiding());
        assert_eq!(pointing.headline("pt", 0), "Clique em Entrar e digite a sua senha");
        assert_eq!(pointing.summary("pt", 0).as_deref(), Some("Codex aponta para “Entrar”"));
        guide["computerControl"]["phase"] = json!("paused");
        let acting = read_control_state(&guide, "pt").unwrap();
        assert_eq!(acting.headline("pt", 0), "Clique em Entrar e digite a sua senha");
        assert_eq!(acting.summary("pt", 0).as_deref(), Some("Codex volta quando você parar"));
        assert_eq!(acting.actions(), [PanelAction::KeepPaused, PanelAction::Stop]);
        assert!(!read_control_state(&snapshot("active"), "pt").unwrap().is_guiding());
    }

    #[test]
    fn stop_remains_available_during_the_answer_delay_and_while_waiting_for_the_host() {
        let mut panel = session("asking");
        let shown = Instant::now();
        panel.present_decision(shown);
        assert!(panel.is_enabled(PanelAction::Stop, shown));
        assert!(!panel.is_enabled(PanelAction::Allow, shown));
        assert!(!panel.is_enabled(PanelAction::Deny, shown));
        let armed = shown + ANSWER_ARMING_DELAY;
        assert!(panel.send(PanelAction::Allow, armed).is_some());
        assert_eq!(panel.send(PanelAction::Stop, armed), Some(("computerControlSet", json!({"action": "stop"}))));
    }

    #[test]
    fn answers_are_refused_until_the_request_was_visible_for_the_delay() {
        let mut session = session("asking");
        let shown = Instant::now();
        assert!(!session.is_enabled(PanelAction::Allow, shown + ANSWER_ARMING_DELAY));
        assert!(session.present_decision(shown));
        assert!(!session.present_decision(shown + ANSWER_ARMING_DELAY));
        assert_eq!(session.send(PanelAction::Allow, shown + ANSWER_ARMING_DELAY - Duration::from_millis(1)), None);
        let sent = session.send(PanelAction::Allow, shown + ANSWER_ARMING_DELAY);
        assert_eq!(sent, Some(("computerControlAnswer", json!({"id": "p1", "allow": true, "always": false}))));
    }

    #[test]
    fn a_new_request_starts_the_delay_again() {
        let mut session = session("asking");
        let shown = Instant::now();
        session.present_decision(shown);
        let mut next = snapshot("asking");
        next["computerControl"]["permission"]["id"] = json!("p2");
        session.follow(read_control_state(&next, "pt"));
        assert!(!session.is_enabled(PanelAction::Deny, shown + ANSWER_ARMING_DELAY));
        assert!(session.present_decision(shown + ANSWER_ARMING_DELAY));
    }

    #[test]
    fn a_request_that_returns_after_a_pause_starts_the_delay_again() {
        let mut session = session("asking");
        let shown = Instant::now();
        session.present_decision(shown);
        session.follow(read_control_state(&snapshot("paused"), "pt"));
        session.follow(read_control_state(&snapshot("asking"), "pt"));
        assert!(!session.is_enabled(PanelAction::Allow, shown + ANSWER_ARMING_DELAY));
        assert!(session.present_decision(shown + ANSWER_ARMING_DELAY));
    }

    #[test]
    fn a_click_disables_the_buttons_until_the_host_replies_and_stop_always_works() {
        let now = Instant::now();
        let mut session = session("active");
        assert_eq!(session.send(PanelAction::Pause, now), Some(("computerControlSet", json!({"action": "pause"}))));
        assert_eq!(session.send(PanelAction::Pause, now), None);
        session.follow(read_control_state(&snapshot("active"), "pt"));
        assert!(!session.is_enabled(PanelAction::Pause, now));
        assert_eq!(session.send(PanelAction::Stop, now), Some(("computerControlSet", json!({"action": "stop"}))));
        session.receive_reply();
        assert!(session.is_enabled(PanelAction::Pause, now));
        session.send(PanelAction::Pause, now);
        let mut held = snapshot("paused");
        held["computerControl"]["isHeld"] = json!(true);
        session.follow(read_control_state(&held, "pt"));
        assert!(session.present_decision(now));
        assert!(session.is_enabled(PanelAction::Stop, now));
        assert!(!session.is_enabled(PanelAction::Resume, now));
        assert!(session.is_enabled(PanelAction::Resume, now + ANSWER_ARMING_DELAY));
        session.follow(read_control_state(&snapshot("paused"), "pt"));
        assert!(session.is_enabled(PanelAction::KeepPaused, now));
    }
}
