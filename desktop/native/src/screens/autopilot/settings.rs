use crate::design::kit::SegmentOptions;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use super::setup::{Setup, Status, read_setup, stage_list};
use crate::design::i18n::pick;
use crate::design::theme::Theme;
use crate::host::model::{Model, ModelEvent};
use crate::screens::settings::ui;

const MEMORY_CHOICES_MIB: [u64; 3] = [2048, 3072, 4096];
const IDLE_CHOICES_MINUTES: [u64; 3] = [2, 5, 15];
const MIB_PER_GIB: u64 = 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Preferences {
    memory_limit_mib: u64,
    idle_minutes: u64,
    allows_internet: bool,
    keeps_logins: bool,
}

fn read_preferences(answer: &Value) -> Option<Preferences> {
    Some(Preferences {
        memory_limit_mib: answer["memoryLimitMiB"].as_u64()?,
        idle_minutes: answer["idleMinutes"].as_u64()?,
        allows_internet: answer["allowsInternet"].as_bool()?,
        keeps_logins: answer["keepsLogins"].as_bool()?,
    })
}

pub(crate) fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| AutopilotSettings::new(model, window, cx)).into()
}

struct AutopilotSettings {
    model: Entity<Model>,
    setup: Option<Setup>,
    preferences: Option<Preferences>,
    is_waiting_for_host: bool,
    _changes: Subscription,
}

struct PreferenceChoices {
    id: &'static str,
    choices: [u64; 3],
    selected: u64,
    label: fn(u64) -> String,
    field: &'static str,
}

struct PreferenceLabel {
    id: &'static str,
    title: &'static str,
    hint: &'static str,
}

impl AutopilotSettings {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe(&model, |this: &mut Self, model, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot)
                && let Some(setup) = read_setup(&model.read(cx).store.snapshot["autopilotSetup"])
            {
                this.setup = Some(setup);
                cx.notify();
            }
        });
        let setup = read_setup(&model.read(cx).store.snapshot["autopilotSetup"]);
        let mut this = Self { model, setup, preferences: None, is_waiting_for_host: false, _changes };
        this.send_setup_command("autopilotSetup", Value::Null, window, cx);
        this.send_preference_request(json!({ "id": "autopilot", "name": "settings" }), window, cx);
        this
    }

    fn send_setup_command(&mut self, command: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.is_waiting_for_host = true;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, |this, answer, window, cx| {
            this.is_waiting_for_host = false;
            match answer {
                Ok(answer) => this.setup = read_setup(&answer).or(this.setup.take()),
                Err(error) => ui::toast_error(error, window, cx),
            }
        });
    }

    fn send_preference_request(&mut self, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(SettingsRequest { model: &self.model, command: "plugin", input }, window, cx, |this, answer, window, cx| match answer {
            Ok(answer) => this.preferences = read_preferences(&answer).or(this.preferences),
            Err(error) => ui::toast_error(error, window, cx),
        });
    }

    fn update_preference(&mut self, change: Value, window: &mut Window, cx: &mut Context<Self>) {
        self.send_preference_request(json!({ "id": "autopilot", "name": "update", "input": change }), window, cx);
    }

    fn install(&mut self, allows_shared_kernel: bool, window: &mut Window, cx: &mut Context<Self>) {
        let input = if allows_shared_kernel { json!({ "allowsSharedKernel": true }) } else { json!({}) };
        self.send_setup_command("autopilotInstall", input, window, cx);
    }

    fn confirm_removal(&self, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        let locale = self.model.read(cx).store.locale().to_owned();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let this = this.clone();
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(pick(&locale, "Cancelar", "Cancel"))
                .ok_text(pick(&locale, "Remover", "Remove"))
                .on_ok(move |_, window, cx| {
                    let _ = this.update(cx, |this, cx| this.send_setup_command("autopilotUninstall", Value::Null, window, cx));
                    true
                });
            dialog
                .title(pick(&locale, "Remover o Autopiloto?", "Remove Autopiloto?"))
                .child(pick(
                    &locale,
                    "Apaga a tela do agente deste computador. Para usar de novo, instale outra vez.",
                    "Deletes the agent's screen from this computer. To use it again, install it again.",
                ))
                .button_props(buttons)
        });
    }

    fn setup_actions(&self, setup: &Setup, locale: &str, cx: &mut Context<Self>) -> Div {
        let is_waiting = self.is_waiting_for_host;
        let shares_kernel = setup.shares_kernel;
        let install = |label: &'static str, allows_shared_kernel: bool, cx: &mut Context<Self>| {
            ui::primary("autopilot-install", label)
                .disabled(is_waiting)
                .on_click(cx.listener(move |this, _, window, cx| this.install(allows_shared_kernel, window, cx)))
        };
        let remove = |cx: &mut Context<Self>| {
            ui::button("autopilot-remove", pick(locale, "Remover", "Remove"))
                .danger()
                .disabled(is_waiting)
                .on_click(cx.listener(|this, _, window, cx| this.confirm_removal(window, cx)))
        };
        let actions = div().flex().flex_shrink_0().gap(px(8.));
        match setup.status {
            Status::NeedsInstall => actions.child(install(pick(locale, "Instalar", "Install"), false, cx)),
            Status::NeedsSharedKernelConsent => actions.child(install(pick(locale, "Aceitar e instalar", "Accept and install"), true, cx)),
            Status::Failed => actions.child(remove(cx)).child(install(pick(locale, "Tentar de novo", "Try again"), shares_kernel, cx)),
            Status::Ready => actions.child(remove(cx)),
            Status::Unsupported | Status::MissingPodman | Status::Installing => actions,
        }
    }

    fn setup_panel(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let Some(setup) = self.setup.clone() else {
            return ui::panel(theme).p(px(16.)).child(ui::skeleton(40., theme));
        };
        let title = setup.title(locale);
        let description = setup.description(locale);
        let header = ui::row(title, Some(description.into()), theme).border_b_0().child(self.setup_actions(&setup, locale, cx));
        let panel = ui::panel(theme).child(header);
        if !setup.is_installing() {
            return panel;
        }
        panel.child(div().px(px(16.)).pb(px(16.)).child(stage_list(&setup, locale, theme)))
    }

    fn preference_row(PreferenceLabel { id, title, hint }: PreferenceLabel, control: impl IntoElement, theme: &Theme) -> Div {
        div()
            .min_h(theme.control.lg)
            .w_full()
            .px(px(16.))
            .py(px(10.))
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap(px(12.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(div().font_weight(FontWeight::MEDIUM).child(title))
                    .child(ui::info_hint(id, hint, theme)),
            )
            .child(control)
    }

    fn choice_control(
        &self,
        PreferenceChoices { id, choices, selected, label, field }: PreferenceChoices,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let options = choices.map(|choice| (choice, label(choice)));
        let this = cx.entity().downgrade();
        crate::design::kit::segmented(
            SegmentOptions { id, options: &options, selected: Some(selected) },
            theme,
            move |choice, window, cx| {
                let _ = this.update(cx, |this, cx| this.update_preference(json!({ (field): choice }), window, cx));
            },
        )
    }

    fn preference_switch(&self, id: &'static str, is_on: bool, field: &'static str, cx: &mut Context<Self>) -> Switch {
        Switch::new(id)
            .checked(is_on)
            .on_click(cx.listener(move |this, is_on: &bool, window, cx| this.update_preference(json!({ (field): *is_on }), window, cx)))
    }

    fn preferences_panel(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let Some(preferences) = self.preferences else { return div() };
        let memory = self.choice_control(
            PreferenceChoices {
                id: "autopilot-memory",
                choices: MEMORY_CHOICES_MIB,
                selected: preferences.memory_limit_mib,
                label: |mib| format!("{} GB", mib / MIB_PER_GIB),
                field: "memoryLimitMiB",
            },
            theme,
            cx,
        );
        let idle = self.choice_control(
            PreferenceChoices {
                id: "autopilot-idle",
                choices: IDLE_CHOICES_MINUTES,
                selected: preferences.idle_minutes,
                label: |minutes| format!("{minutes} min"),
                field: "idleMinutes",
            },
            theme,
            cx,
        );
        let internet = self.preference_switch("autopilot-internet", preferences.allows_internet, "allowsInternet", cx);
        let logins = self.preference_switch("autopilot-logins", preferences.keeps_logins, "keepsLogins", cx);
        ui::panel(theme)
            .child(Self::preference_row(
                PreferenceLabel {
                    id: "autopilot-memory-hint",
                    title: pick(locale, "Memória por tela", "Memory per screen"),
                    hint: pick(
                        locale,
                        "Quanto da memória do computador cada tela pode usar.",
                        "How much of the computer's memory each screen may use.",
                    ),
                },
                memory,
                theme,
            ))
            .child(Self::preference_row(
                PreferenceLabel {
                    id: "autopilot-idle-hint",
                    title: pick(locale, "Desligar sem uso", "Turn off when idle"),
                    hint: pick(
                        locale,
                        "A tela desliga sozinha depois desse tempo parada.",
                        "The screen turns itself off after this long without use.",
                    ),
                },
                idle,
                theme,
            ))
            .child(Self::preference_row(
                PreferenceLabel {
                    id: "autopilot-internet-hint",
                    title: pick(locale, "Acesso à internet", "Internet access"),
                    hint: pick(locale, "Permite que a tela do agente abra sites.", "Lets the agent's screen open websites."),
                },
                internet,
                theme,
            ))
            .child(Self::preference_row(
                PreferenceLabel { id: "autopilot-logins-hint",
                title: pick(locale, "Manter logins neste projeto", "Keep sign-ins in this project"),
                hint: pick(locale, "Guarda as sessões dos sites para a próxima tela deste projeto.", "Saves website sessions for this project's next screen.") },
                logins,
                theme,
            )
            .border_b_0())
    }
}

impl Render for AutopilotSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(self.setup_panel(locale, &theme, cx))
            .child(self.preferences_panel(locale, &theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{Preferences, read_preferences};
    use serde_json::json;

    #[test]
    fn reads_the_preferences_from_the_service() {
        let answer = json!({"memoryLimitMiB": 3072, "idleMinutes": 5, "allowsInternet": true, "keepsLogins": false});
        let expected = Preferences { memory_limit_mib: 3072, idle_minutes: 5, allows_internet: true, keeps_logins: false };
        assert_eq!(read_preferences(&answer), Some(expected));
        assert_eq!(read_preferences(&json!({"memoryLimitMiB": 3072})), None);
    }
}
