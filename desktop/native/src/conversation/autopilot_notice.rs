use crate::design::{ViewStyle, WindowScope};
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::bars::approval_button;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::host::model::Model;
pub(crate) use crate::host::store::list_autopilot_screens as screens_of;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PersonRequest {
    Permission,
    Handover,
    Secret,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ScreenRequest {
    pub screen_id: String,
    pub permission_id: String,
    pub kind: PersonRequest,
    pub screen_label: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ScreenNotice {
    pub screen_count: usize,
    pub requests: Vec<ScreenRequest>,
}

pub(crate) fn has_screens(snapshot: &Value, conversation_id: &str) -> bool {
    screens_of(snapshot, conversation_id).next().is_some()
}

pub(crate) fn is_person_awaited(snapshot: &Value, conversation_id: &str) -> bool {
    screens_of(snapshot, conversation_id).any(|screen| read_person_request(screen).is_some())
}

pub(crate) fn read_person_request(screen: &Value) -> Option<PersonRequest> {
    match screen["waitsFor"].as_str()? {
        "permission" => Some(PersonRequest::Permission),
        "handover" => Some(PersonRequest::Handover),
        "secret" => Some(PersonRequest::Secret),
        _ => None,
    }
}

pub(crate) fn label_screen(agent: &str, screen_name: &str) -> String {
    if screen_name.is_empty() { agent.to_owned() } else { format!("{agent} · {screen_name}") }
}

fn read_request(screen: &Value) -> Option<ScreenRequest> {
    let permission = &screen["permission"];
    let kind = read_person_request(screen)?;
    let action = if kind == PersonRequest::Handover { &permission["detail"] } else { &permission["title"] };
    let detail = [action, &permission["operation"]["scope"]].map(|text| text.as_str().unwrap_or_default());
    Some(ScreenRequest {
        screen_id: screen["id"].as_str()?.to_owned(),
        permission_id: permission["id"].as_str()?.to_owned(),
        kind,
        screen_label: label_screen(screen["agent"].as_str().unwrap_or_default(), screen["screenName"].as_str().unwrap_or_default()),
        detail: detail.into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" · ").replace('\n', " "),
    })
}

pub(crate) fn read_notice(snapshot: &Value, conversation_id: &str) -> Option<ScreenNotice> {
    let screens: Vec<_> = screens_of(snapshot, conversation_id).collect();
    let requests = screens.iter().filter_map(|screen| read_request(screen)).collect();
    (!screens.is_empty()).then_some(ScreenNotice { screen_count: screens.len(), requests })
}

fn select_screen_to_open<'snapshot>(snapshot: &'snapshot Value, conversation: &'snapshot str, wanted: Option<&str>) -> Option<&'snapshot str> {
    screens_of(snapshot, conversation)
        .filter_map(|screen| Some((screen["id"].as_str()?, read_person_request(screen).is_some())))
        .filter(|(screen_id, _)| wanted.is_none_or(|requested| requested == *screen_id))
        .min_by_key(|(_, is_waiting)| !is_waiting)
        .map(|(screen_id, _)| screen_id)
}

pub(crate) fn show_screen(model: &Entity<Model>, screen_id: Option<&str>, cx: &mut App) {
    let store = &model.read(cx).store;
    let conversation = store.conversation_id().unwrap_or_default();
    let Some(screen_id) = select_screen_to_open(&store.snapshot, conversation, screen_id).map(str::to_owned) else { return };
    model.update(cx, |model, cx| model.set_ui(cx, |ui| {
        ui.inspector = true;
        ui.task_id = None;
        ui.autopilot = Some(crate::host::store::AutopilotPanel {
            screen_id,
            maximized: ui.autopilot.as_ref().is_some_and(|panel| panel.maximized),
        });
    }));
}

pub(crate) fn screens_on_label(screen_count: usize, locale: &str) -> String {
    match screen_count {
        0 | 1 => pick(locale, "Autopiloto ligado", "Autopiloto is on").to_owned(),
        _ => pick(locale, "Autopiloto · {count} telas ligadas", "Autopiloto · {count} screens on").replace("{count}", &screen_count.to_string()),
    }
}

fn notice_row(is_warning: bool, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(8.))
        .px(px(12.))
        .py(px(6.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(if is_warning { theme.warning.opacity(0.4) } else { theme.line })
        .bg(theme.surface)
}

fn screens_row(model: &Entity<Model>, screen_count: usize, locale: &str, theme: &Theme) -> Div {
    let model = model.clone();
    let action = if screen_count > 1 { pick(locale, "Ver telas", "View screens") } else { pick(locale, "Ver tela", "View screen") };
    let open = approval_button("autopilot-show", action, false, theme)
        .icon(Icon::default().path(kit::icon_path("Eye")).with_size(theme.icon.sm))
        .on_click(move |_, _, cx| show_screen(&model, None, cx));
    notice_row(false, theme)
        .child(kit::icon("Monitor", theme.icon.sm, theme.accent))
        .child(div().flex_1().min_w_0().truncate().child(screens_on_label(screen_count, locale)))
        .child(open)
}

fn request_row(model: &Entity<Model>, request: &ScreenRequest, locale: &str, theme: &Theme) -> Div {
    let is_handover = request.kind == PersonRequest::Handover;
    let (glyph, title, action, action_glyph) = if is_handover {
        ("Hand", pick(locale, "{agent} precisa de você na tela", "{agent} needs you on the screen"), pick(locale, "Assumir controle", "Take control"), "Hand")
    } else {
        ("ShieldQuestion", pick(locale, "{agent} pede sua permissão na tela", "{agent} asks for your permission on the screen"), pick(locale, "Ver pedido", "See request"), "Eye")
    };
    let answer = is_handover.then(|| json!({ "id": request.permission_id, "allow": true }));
    let model = model.clone();
    let screen_id = request.screen_id.clone();
    let respond =
        approval_button(SharedString::from(format!("autopilot-request-{}", request.permission_id)), action, true, theme)
            .icon(Icon::default().path(kit::icon_path(action_glyph)).with_size(theme.icon.sm))
            .on_click(move |_, window, cx| {
                show_screen(&model, Some(&screen_id), cx);
                if let Some(answer) = answer.clone() {
                    crate::shell::run_command(&model, "autopilotAnswer", answer, WindowScope { window, cx });
                }
            });
    notice_row(true, theme)
        .child(kit::icon(glyph, theme.icon.sm, theme.warning))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(div().truncate().child(title.replace("{agent}", &request.screen_label)))
                .when(!request.detail.is_empty(), |text| {
                    text.child(div().line_clamp(2).text_color(theme.muted).child(request.detail.clone()))
                }),
        )
        .child(respond)
}

pub(crate) fn notice_rows(
    model: &Entity<Model>,
    notice: &ScreenNotice,
    shown_screen: Option<&str>,
    ViewStyle { locale, theme }: ViewStyle<'_, '_>,
) -> Vec<Div> {
    let mut rows: Vec<_> = notice
        .requests
        .iter()
        .filter(|request| Some(request.screen_id.as_str()) != shown_screen)
        .map(|request| request_row(model, request, locale, theme))
        .collect();
    if rows.is_empty() {
        rows.push(screens_row(model, notice.screen_count, locale, theme));
    }
    rows
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{PersonRequest, ScreenNotice, has_screens, is_person_awaited, read_notice, select_screen_to_open, screens_on_label};

    #[test]
    fn opening_a_notice_prefers_a_waiting_screen_and_never_redirects_an_explicit_choice() {
        let snapshot = json!({"autopilotScreens": [
            {"id": "other", "conversationId": "c2", "waitsFor": "permission"},
            {"id": "first", "conversationId": "c1"},
            {"id": "waiting", "conversationId": "c1", "waitsFor": "secret"},
            {"id": "next", "conversationId": "c1", "waitsFor": "handover"},
        ]});
        assert_eq!(select_screen_to_open(&snapshot, "c1", None), Some("waiting"));
        assert_eq!(select_screen_to_open(&snapshot, "c1", Some("first")), Some("first"));
        assert_eq!(select_screen_to_open(&snapshot, "c1", Some("other")), None);
        assert_eq!(select_screen_to_open(&snapshot, "c1", Some("gone")), None);
    }

    #[test]
    fn a_conversation_is_told_about_its_screens_and_what_each_one_asks() {
        let snapshot = json!({"autopilotScreens": [
            {"id": "a", "conversationId": "c1", "phase": "active"},
            {"id": "b", "conversationId": "c1", "agent": "Lia", "phase": "asking", "waitsFor": "permission", "permission": {"id": "p", "title": "Clicar em Comprar", "detail": "Pedido", "operation": {"scope": "https://loja.com"}}},
            {"id": "c", "conversationId": "c1", "agent": "Otto", "screenName": "Comprador", "phase": "asking", "waitsFor": "handover", "permission": {"id": "h", "title": "Sua vez", "detail": "Digite\no código"}},
            {"id": "d", "conversationId": "c1", "phase": "asking", "waitsFor": "secret"},
            {"id": "e", "conversationId": "c2", "phase": "active"},
        ]});
        let notice = read_notice(&snapshot, "c1").unwrap();
        let details: Vec<_> = notice.requests.iter().map(|request| (request.screen_label.as_str(), request.kind, request.detail.as_str())).collect();
        assert_eq!(notice.screen_count, 4);
        assert_eq!(details, [("Lia", PersonRequest::Permission, "Clicar em Comprar · https://loja.com"), ("Otto · Comprador", PersonRequest::Handover, "Digite o código")]);
        assert!(is_person_awaited(&snapshot, "c1") && !is_person_awaited(&snapshot, "c2"));
        assert_eq!(read_notice(&snapshot, "c2"), Some(ScreenNotice { screen_count: 1, requests: vec![] }));
        assert_eq!(read_notice(&snapshot, "c3"), None);
        assert!(!has_screens(&json!({"autopilotScreens": [{"conversationId": ""}]}), ""));
        assert_eq!(screens_on_label(3, "pt"), "Autopiloto · 3 telas ligadas");
    }
}
