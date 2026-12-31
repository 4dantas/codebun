use crate::design::WindowScope;
use crate::screens::settings::ui::SettingsRequest;
use super::*;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::notification::Notification;

const DIALOG_WIDTH: f32 = 540.;

struct SshTask {
    model: Entity<Model>,
    request: Value,
    scope: &'static str,
    machine_name: String,
    directory: Entity<InputState>,
    prompt: Entity<TextareaState>,
    is_sending: bool,
    is_granting: bool,
}

fn normalize_directory(entered: &str) -> Option<String> {
    let directory = entered.trim().trim_end_matches('/');
    let is_absolute = directory
        .strip_prefix('/')
        .is_some_and(|path| path.split('/').all(|part| !part.is_empty() && part != "." && part != ".."));
    (is_absolute && !directory.chars().any(char::is_control)).then(|| directory.to_owned())
}

pub(super) fn open(model: Entity<Model>, target: String, scope: &'static str, WindowScope { window, cx }: WindowScope<'_, App>) {
    let store = &model.read(cx).store;
    let locale = store.locale().to_owned();
    let settings = &store.snapshot["execution"];
    let machine_name = cards::read_environment_label(settings, &cards::EnvironmentTarget::Machine(target.clone()), &locale);
    let title = format!("{} · {machine_name}", pick(&locale, "Tarefa direta", "Direct task"));
    let request = json!({
        "target": target, "projectId": settings["projectId"], "conversationId": settings["conversationId"],
    });
    let view = cx.new(|cx| {
        let directory = cx.new(|cx| InputState::new(window, cx).placeholder("/srv/app"));
        let prompt = cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 7));
        cx.observe(&directory, |_, _, cx| cx.notify()).detach();
        cx.observe(&prompt, |_, _, cx| cx.notify()).detach();
        SshTask { model, request, scope, machine_name, directory, prompt, is_sending: false, is_granting: false }
    });
    let focus = view.read(cx).directory.read(cx).focus_handle(cx);
    window.open_dialog(cx, move |dialog, _, cx| {
        let (submit_view, cancel_view) = (view.downgrade(), view.downgrade());
        style_execution_dialog(dialog, DIALOG_WIDTH, Theme::global(cx))
            .title(div().font_weight(FontWeight::SEMIBOLD).child(title.clone()))
            .on_ok(move |_, window, cx| {
                let _ = submit_view.update(cx, |dialog, cx| dialog.submit(window, cx));
                false
            })
            .on_cancel(move |_, _, cx| cancel_view.upgrade().is_none_or(|dialog| !dialog.read(cx).is_sending))
            .child(AnyView::from(view.clone()))
    });
    window.defer(cx, move |window, cx| focus.focus(window, cx));
}

impl SshTask {
    fn has_permissions(&self, cx: &App) -> bool {
        let effective = &self.model.read(cx).store.snapshot["execution"]["effective"];
        effective["credentials"] == true && effective["internet"] == true
    }

    fn entered_directory(&self, cx: &App) -> Option<String> {
        normalize_directory(&self.directory.read(cx).value())
    }

    fn can_send(&self, cx: &App) -> bool {
        self.has_permissions(cx)
            && !self.is_sending
            && !self.prompt.read(cx).value().trim().is_empty()
            && self.entered_directory(cx).is_some()
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(directory) = self.entered_directory(cx).filter(|_| self.can_send(cx)) else { return };
        self.request["directory"] = json!(directory);
        self.request["prompt"] = json!(self.prompt.read(cx).value().trim());
        self.is_sending = true;
        let locale = self.model.read(cx).store.locale().to_owned();
        let sent = pick(&locale, "Tarefa enviada para {machine}. Acompanhe na conversa.", "Task sent to {machine}. Follow it in the conversation.")
            .replace("{machine}", &self.machine_name);
        ui::request(SettingsRequest { model: &self.model, command: "runSshTask", input: self.request.clone() }, window, cx, move |view, reply, window, cx| {
            view.is_sending = false;
            match reply {
                Ok(_) => {
                    window.close_dialog(cx);
                    window.push_notification(Notification::success(sent), cx);
                }
                Err(error) => ui::toast_error(error, window, cx),
            }
            cx.notify();
        });
        cx.notify();
    }

    fn grant_permission(&mut self, field: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_granting {
            return;
        }
        let input = policy_field_request(field, Some(json!(true)), self.scope, &self.model.read(cx).store.snapshot["execution"]);
        self.is_granting = true;
        ui::request(
            SettingsRequest { model: &self.model, command: "setExecutionSettings", input },
            window,
            cx,
            |view, answer, window, cx| {
                view.is_granting = false;
                if let Err(error) = answer {
                    ui::toast_error(error, window, cx);
                }
                cx.notify();
            },
        );
        cx.notify();
    }

    fn agent_name(&self, cx: &App) -> String {
        let store = &self.model.read(cx).store;
        let engine = store.snapshot["principal"]["engine"].as_str().unwrap_or_default();
        store.agents.product_label(engine.split('@').next().unwrap_or_default()).to_string()
    }

    fn build_agent_warning(&self, locale: &str, theme: &Theme, cx: &App) -> Div {
        let is_read_only = self.model.read(cx).store.snapshot["conversation"]["mode"] == "plan";
        let warning = if is_read_only {
            pick(locale, "Conversa em Plan: {agent} só lê a pasta.", "Conversation in Plan: {agent} only reads the folder.")
        } else {
            pick(locale, "{agent} altera arquivos e roda comandos direto na máquina, sem contêiner.",
                "{agent} changes files and runs commands directly on the machine, without a container.")
        };
        let requirement = pick(locale, "{agent} precisa estar instalado e com login feito nessa máquina. A tarefa usa a sua conta SSH.",
            "{agent} must be installed and signed in on that machine. The task uses your SSH account.");
        let agent = self.agent_name(cx);
        div().flex().items_center().gap(px(6.))
            .child(ui::note_with_icon("TriangleAlert", warning.replace("{agent}", &agent), theme.warning, theme).flex_1().min_w_0())
            .child(ui::info_hint("ssh-task-requirement", requirement.replace("{agent}", &agent), theme))
    }
}

impl Render for SshTask {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let theme = Theme::global(cx).clone();
        let settings = store.snapshot["execution"].clone();
        let page = ExecutionPage {
            settings: &settings, project: "", scope: self.scope, locale: &locale, theme: &theme, is_saving: self.is_granting,
        };
        let entered = self.directory.read(cx).value();
        let is_directory_rejected = !entered.trim().is_empty() && self.entered_directory(cx).is_none();
        let directory_rule = pick(&locale, "Caminho completo de uma pasta que já existe na máquina, sem link simbólico.",
            "Full path of a folder that already exists on the machine, without symbolic links.");
        let rejection = is_directory_rejected.then(|| {
            ui::note(pick(&locale, "Use o caminho completo, sem link simbólico.", "Use the full path, without symbolic links."), &theme).text_color(theme.warning)
        });
        let send_label = if self.is_sending { pick(&locale, "Enviando…", "Sending…") } else { pick(&locale, "Enviar tarefa", "Send task") };
        let permission_notice = page.missing_remote_permission().map(|field| {
            page.permission_notice(field, cx.listener(move |dialog, _, window, cx| dialog.grant_permission(field, window, cx)))
        });
        div().flex().flex_col().gap(px(12.))
            .child(self.build_agent_warning(&locale, &theme, cx))
            .children(permission_notice)
            .child(div().flex().flex_col().gap(px(6.))
                .child(div().flex().items_center().gap(px(4.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(pick(&locale, "Pasta na máquina", "Folder on the machine")))
                    .child(ui::info_hint("ssh-task-directory-rule", directory_rule, &theme)))
                .child(Input::new(&self.directory).disabled(self.is_sending))
                .children(rejection))
            .child(div().flex().flex_col().gap(px(6.))
                .child(div().font_weight(FontWeight::MEDIUM).child(pick(&locale, "Tarefa", "Task")))
                .child(Textarea::new(&self.prompt).disabled(self.is_sending)))
            .child(div().flex().justify_end().gap(px(8.))
                .child(ui::button("cancel-ssh", pick(&locale, "Cancelar", "Cancel"))
                    .disabled(self.is_sending)
                    .on_click(|_, window, cx| window.close_dialog(cx)))
                .child(ui::primary("submit-ssh", send_label)
                    .disabled(!self.can_send(cx)).on_click(cx.listener(|dialog, _, window, cx| dialog.submit(window, cx)))))
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_directory;

    #[test]
    fn a_trailing_slash_is_dropped_and_paths_the_machine_would_refuse_are_not_sent() {
        assert_eq!(normalize_directory(" /srv/app/ ").as_deref(), Some("/srv/app"));
        assert_eq!(normalize_directory("/srv/my app").as_deref(), Some("/srv/my app"));
        for refused in ["", "/", "srv/app", "~/app", "/srv//app", "/srv/../etc", "/srv/./app", "/srv/a\u{7}pp"] {
            assert_eq!(normalize_directory(refused), None, "{refused}");
        }
    }
}
