use crate::design::WindowScope;
use super::*;

const MAX_GROUP_NAME_CHARS: usize = 60;
const NAME_DIALOG_WIDTH_IN_CONTROLS: f32 = 11.;

pub(crate) struct NamePrompt {
    pub heading: &'static str,
    pub placeholder: &'static str,
    pub current: String,
    pub locale: String,
}

pub(crate) fn ask_name(
    prompt: NamePrompt, window: &mut Window, cx: &mut App,
    save: impl Fn(String, &mut Window, &mut App) + 'static,
) {
    let save = Rc::new(save);
    window.defer(cx, move |window, cx| {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(prompt.placeholder).default_value(prompt.current));
        window.open_alert_dialog(cx, move |dialog, _, cx| {
            let typed = input.clone();
            let save = save.clone();
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(pick(&prompt.locale, "Cancelar", "Cancel"))
                .ok_text(pick(&prompt.locale, "Salvar", "Save"))
                .on_ok(move |_, window, cx| {
                    let Some(name) = valid_name(&typed.read(cx).value()) else { return false };
                    save(name, window, cx);
                    true
                });
            dialog.width(Theme::global(cx).control.md * NAME_DIALOG_WIDTH_IN_CONTROLS)
                .title(prompt.heading)
                .child(Input::new(&input))
                .button_props(buttons)
        });
    });
}

pub(crate) fn valid_name(text: &str) -> Option<String> {
    let name: String = text.trim().chars().take(MAX_GROUP_NAME_CHARS).collect();
    (!name.is_empty()).then_some(name)
}

pub(crate) struct GroupCommand {
    name: &'static str,
    input: Value,
}

impl GroupCommand {
    pub(crate) fn create(name: String) -> Self {
        Self { name: "sessionFolderCreate", input: json!({ "name": name }) }
    }

    pub(crate) fn rename(group_id: &str, name: String) -> Self {
        Self { name: "sessionFolderRename", input: json!({ "id": group_id, "name": name }) }
    }

    pub(crate) fn delete(group_id: &str) -> Self {
        Self { name: "sessionFolderDelete", input: json!({ "id": group_id }) }
    }
}

pub(crate) fn change_group(
    model: &Entity<Model>,
    command: GroupCommand,
    WindowScope { window, cx }: WindowScope<'_, App>,
    complete: impl FnOnce(Value, &mut Window, &mut App) + 'static,
) {
    let reply = model.read(cx).call(command.name, command.input, cx);
    let model = model.clone();
    window.spawn(cx, async move |cx| {
        let response = reply.await;
        let _ = cx.update(|window, cx| match response {
            Ok(answer) => {
                model.update(cx, |model, cx| model.refresh_session_groups(cx));
                complete(answer, window, cx);
            }
            Err(error) => crate::shell::toast_error(error, window, cx),
        });
    }).detach();
}
