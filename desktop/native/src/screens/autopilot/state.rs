use serde_json::Value;

use crate::conversation::autopilot_notice::{PersonRequest, label_screen, read_person_request, screens_of};
use crate::design::i18n::pick;

const MILLISECONDS_PER_MINUTE: u64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Phase {
    Starting,
    Active,
    Paused,
    Asking,
    FillingSecret,
    Idle,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PermissionAsk {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub typed_text: String,
    pub destination: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ScreenState {
    pub id: String,
    pub screen_name: String,
    pub request: Option<PersonRequest>,
    pub handover_request: String,
    pub phase: Phase,
    pub is_person_in_control: bool,
    pub agent: String,
    pub engine: String,
    pub avatar_seed: String,
    pub purpose: String,
    pub activity: String,
    pub activity_detail: String,
    pub stops_at: Option<u64>,
    pub permission: Option<PermissionAsk>,
    pub(super) automatic: Option<crate::screens::permission_mode::AutomaticPermissions>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Status {
    Starting,
    AgentInControl,
    PersonInControl,
    Paused,
    WaitingForPerson,
    Stopped { minutes_left: Option<u64> },
}

fn text_field(object: &Value, key: &str) -> String {
    object[key].as_str().unwrap_or_default().to_owned()
}

fn read_permission(permission: &Value) -> Option<PermissionAsk> {
    Some(PermissionAsk {
        id: permission["id"].as_str()?.to_owned(),
        title: text_field(permission, "title"),
        detail: text_field(permission, "detail"),
        typed_text: text_field(&permission["operation"], "command"),
        destination: text_field(&permission["operation"], "scope"),
    })
}

pub(crate) fn read_screens(snapshot: &Value, conversation_id: &str) -> Vec<ScreenState> {
    screens_of(snapshot, conversation_id).filter_map(read_screen_state).collect()
}

fn read_screen_state(screen: &Value) -> Option<ScreenState> {
    let request = read_person_request(screen);
    let phase = match screen["phase"].as_str() {
        Some("starting") => Phase::Starting,
        Some("paused") => Phase::Paused,
        Some("idle") => Phase::Idle,
        Some("asking") if request.is_some() => Phase::Asking,
        Some("asking") => Phase::FillingSecret,
        _ => Phase::Active,
    };
    Some(ScreenState {
        id: screen["id"].as_str()?.to_owned(),
        screen_name: text_field(screen, "screenName"),
        request,
        handover_request: text_field(screen, "handoverRequest"),
        phase,
        is_person_in_control: screen["controlledBy"] == "person",
        agent: text_field(screen, "agent"),
        engine: text_field(screen, "engine"),
        avatar_seed: text_field(screen, "avatarSeed"),
        purpose: text_field(screen, "purpose").replace('\n', " "),
        activity: text_field(screen, "activity"),
        activity_detail: text_field(screen, "activityDetail").replace('\n', " "),
        stops_at: screen["stopsAt"].as_u64(),
        automatic: crate::screens::permission_mode::AutomaticPermissions::read(screen),
        permission: read_permission(&screen["permission"]).filter(|_| request.is_some()),
    })
}

pub(crate) fn choose_screen<'screens>(screens: &'screens [ScreenState], wanted: Option<&str>) -> Option<&'screens ScreenState> {
    screens
        .iter()
        .find(|screen| Some(screen.id.as_str()) == wanted)
        .or_else(|| screens.iter().find(|screen| screen.request.is_some()))
        .or_else(|| screens.first())
}

pub(crate) fn should_move_keyboard(is_chosen_by_person: bool, did_change_screen: bool, was_controlling: bool) -> bool {
    is_chosen_by_person && (did_change_screen || !was_controlling)
}

fn web_address(detail: &str) -> &str {
    let without_scheme = detail.strip_prefix("https://").or_else(|| detail.strip_prefix("http://")).unwrap_or(detail);
    without_scheme.trim_end_matches('/')
}

impl ScreenState {
    pub(crate) fn label(&self) -> String {
        label_screen(&self.agent, &self.screen_name)
    }

    fn request_label(&self, locale: &str) -> String {
        let template = match self.request {
            Some(PersonRequest::Handover) => pick(locale, "{agent} precisa de você", "{agent} needs you"),
            Some(PersonRequest::Secret) => pick(locale, "{agent} pede uma senha", "{agent} asks for a password"),
            _ => pick(locale, "{agent} pede sua permissão", "{agent} asks for your permission"),
        };
        template.replace("{agent}", &self.agent)
    }

    pub(crate) fn status(&self, clock: u64) -> Status {
        match self.phase {
            Phase::Starting => Status::Starting,
            Phase::Asking => Status::WaitingForPerson,
            _ if self.is_person_in_control => Status::PersonInControl,
            Phase::Paused => Status::Paused,
            Phase::Idle => Status::Stopped {
                minutes_left: self.stops_at.map(|stops_at| stops_at.saturating_sub(clock).div_ceil(MILLISECONDS_PER_MINUTE).max(1)),
            },
            Phase::Active | Phase::FillingSecret => Status::AgentInControl,
        }
    }

    fn activity_templates(&self, locale: &str) -> Option<(&'static str, &'static str)> {
        Some(match self.activity.as_str() {
            "open" => (pick(locale, "Abrindo {target}", "Opening {target}"), pick(locale, "Abrindo uma página", "Opening a page")),
            "click" => (pick(locale, "Clicando em {target}", "Clicking {target}"), pick(locale, "Clicando", "Clicking")),
            "drag" => (pick(locale, "Arrastando {target}", "Dragging {target}"), pick(locale, "Arrastando", "Dragging")),
            "scroll" => (pick(locale, "Rolando {target}", "Scrolling {target}"), pick(locale, "Rolando", "Scrolling")),
            "text" => (pick(locale, "Digitando em {target}", "Typing in {target}"), pick(locale, "Digitando", "Typing")),
            "key" => (pick(locale, "Pressionando {target}", "Pressing {target}"), pick(locale, "Atalho de teclado", "Keyboard shortcut")),
            "point" => (pick(locale, "Apontando para {target}", "Pointing at {target}"), pick(locale, "Apontando", "Pointing")),
            "run" => (pick(locale, "Executando {target}", "Running {target}"), pick(locale, "Executando um comando", "Running a command")),
            "saveFile" => (pick(locale, "Salvando {target}", "Saving {target}"), pick(locale, "Salvando um arquivo", "Saving a file")),
            "copyProject" => (pick(locale, "Copiando o projeto", "Copying the project"), pick(locale, "Copiando o projeto", "Copying the project")),
            "secret" => (pick(locale, "Preenchendo um segredo", "Filling a secret"), pick(locale, "Preenchendo um segredo", "Filling a secret")),
            "screenshot" => (pick(locale, "Vendo a tela", "Viewing screen"), pick(locale, "Vendo a tela", "Viewing screen")),
            "wait" => (pick(locale, "Aguardando", "Waiting"), pick(locale, "Aguardando", "Waiting")),
            _ => return None,
        })
    }

    fn agent_step(&self, locale: &str) -> String {
        let Some((detailed, plain)) = self.activity_templates(locale) else { return self.purpose.clone() };
        if self.activity_detail.is_empty() {
            return plain.to_owned();
        }
        let target = match self.activity.as_str() {
            "open" => web_address(&self.activity_detail),
            _ => &self.activity_detail,
        };
        detailed.replace("{target}", target)
    }

    pub(crate) fn step_label(&self, locale: &str) -> String {
        let step = match self.phase {
            Phase::Starting => pick(locale, "Preparando a tela", "Preparing the screen").to_owned(),
            Phase::Asking => self.request_label(locale),
            _ if self.is_person_in_control => pick(locale, "Você está usando a tela", "You are using the screen").to_owned(),
            _ => self.agent_step(locale),
        };
        if step.is_empty() { self.agent.clone() } else { step }
    }
}

impl Status {
    pub(crate) fn label(self, locale: &str) -> String {
        match self {
            Self::Starting => pick(locale, "Ligando", "Starting").to_owned(),
            Self::AgentInControl => pick(locale, "Agente no controle", "Agent in control").to_owned(),
            Self::PersonInControl => pick(locale, "Você no controle", "You are in control").to_owned(),
            Self::Paused => pick(locale, "Pausado", "Paused").to_owned(),
            Self::WaitingForPerson => pick(locale, "Aguardando você", "Waiting for you").to_owned(),
            Self::Stopped { minutes_left: Some(minutes) } => {
                pick(locale, "Parado · desliga em {minutes} min", "Idle · turns off in {minutes} min").replace("{minutes}", &minutes.to_string())
            }
            Self::Stopped { minutes_left: None } => pick(locale, "Parado", "Idle").to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn screen(changes: Value) -> ScreenState {
        let mut autopilot = json!({"id": "s1", "conversationId": "c1", "phase": "active", "controlledBy": "agent", "agent": "Codex", "purpose": "Testar\no site"});
        for (key, value) in changes.as_object().unwrap() {
            autopilot[key] = value.clone();
        }
        read_screens(&json!({"autopilotScreens": [autopilot]}), "c1").remove(0)
    }

    #[test]
    fn only_the_open_conversation_shows_its_screens() {
        let snapshot = json!({"autopilotScreens": [{"id": "a", "conversationId": "c1"}, {"id": "b", "conversationId": "c2"}, {"id": "c", "conversationId": "c1"}]});
        let ids: Vec<_> = read_screens(&snapshot, "c1").into_iter().map(|screen| screen.id).collect();
        assert_eq!(ids, ["a", "c"]);
        assert!(read_screens(&json!({}), "c1").is_empty());
        assert!(read_screens(&json!({"autopilotScreens": [{"conversationId": ""}]}), "").is_empty());
    }

    #[test]
    fn the_chosen_screen_stays_and_a_waiting_one_comes_before_the_first() {
        let mut waiting = screen(json!({"id": "b", "phase": "asking", "waitsFor": "handover"}));
        let screens = [screen(json!({"id": "a"})), waiting.clone(), screen(json!({"id": "c", "screenName": "Comprador"}))];
        let chosen = |screens: &[ScreenState], wanted| choose_screen(screens, wanted).map(|screen| screen.id.clone());
        assert_eq!(chosen(&screens, Some("c")).as_deref(), Some("c"));
        assert_eq!(chosen(&screens, Some("gone")).as_deref(), Some("b"));
        waiting.request = None;
        assert_eq!(chosen(&[screens[0].clone(), waiting], None).as_deref(), Some("a"));
        assert_eq!(chosen(&[], None), None);
        assert_eq!((screens[0].label().as_str(), screens[2].label().as_str()), ("Codex", "Codex · Comprador"));
    }

    #[test]
    fn the_keyboard_never_follows_a_screen_the_person_did_not_choose() {
        assert!(should_move_keyboard(true, true, true));
        assert!(should_move_keyboard(true, false, false));
        assert!(!should_move_keyboard(true, false, true));
        assert!(!should_move_keyboard(false, true, true));
        assert!(!should_move_keyboard(false, true, false));
    }

    #[test]
    fn the_step_line_says_what_the_agent_waits_for() {
        let step = |waits_for: &str| screen(json!({"phase": "asking", "waitsFor": waits_for})).step_label("pt");
        assert_eq!(step("permission"), "Codex pede sua permissão");
        assert_eq!(step("handover"), "Codex precisa de você");
        assert_eq!(step("secret"), "Codex pede uma senha");
        let filling = screen(json!({"phase": "asking", "activity": "secret"}));
        assert_eq!((filling.phase, filling.step_label("pt").as_str()), (Phase::FillingSecret, "Preenchendo um segredo"));
    }

    #[test]
    fn the_status_follows_phase_control_and_the_countdown() {
        let status = |changes: Value| screen(changes).status(1_000).label("pt");
        assert_eq!(status(json!({"phase": "starting"})), "Ligando");
        assert_eq!(status(json!({})), "Agente no controle");
        assert_eq!(status(json!({"controlledBy": "person"})), "Você no controle");
        assert_eq!(status(json!({"phase": "paused"})), "Pausado");
        assert_eq!(status(json!({"phase": "asking", "waitsFor": "permission", "permission": {"id": "p"}, "controlledBy": "person"})), "Aguardando você");
        assert_eq!(status(json!({"phase": "idle", "stopsAt": 1_000 + 3 * 60_000 + 1})), "Parado · desliga em 4 min");
        assert_eq!(status(json!({"phase": "idle", "stopsAt": 500})), "Parado · desliga em 1 min");
        assert_eq!(status(json!({"phase": "idle"})), "Parado");
    }

    #[test]
    fn the_step_line_names_the_action_and_its_target() {
        let step = |changes: Value| screen(changes).step_label("pt");
        assert_eq!(step(json!({"activity": "open", "activityDetail": "https://exemplo.com/"})), "Abrindo exemplo.com");
        assert_eq!(step(json!({"activity": "click", "activityDetail": "Salvar"})), "Clicando em Salvar");
        assert_eq!(step(json!({"activity": "click"})), "Clicando");
        assert_eq!(step(json!({})), "Testar o site");
        assert_eq!(step(json!({"purpose": ""})), "Codex");
        assert_eq!(step(json!({"controlledBy": "person", "activity": "click"})), "Você está usando a tela");
        assert_eq!(step(json!({"phase": "starting", "activity": "click"})), "Preparando a tela");
    }

    #[test]
    fn a_permission_carries_its_destination_only_while_asking() {
        let permission = json!({"id": "p1", "title": "Enviar", "detail": "formulário", "operation": {"command": "Olá", "scope": "https://a.com"}});
        let asking = screen(json!({"phase": "asking", "waitsFor": "permission", "permission": permission}));
        let request = asking.permission.unwrap();
        assert_eq!((request.typed_text.as_str(), request.destination.as_str()), ("Olá", "https://a.com"));
        assert_eq!(screen(json!({"permission": {"id": "p1"}})).permission, None);
    }
}
