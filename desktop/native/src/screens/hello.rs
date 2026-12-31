use crate::design::WindowScope;
use crate::screens::extensions::ui::ButtonStyle;
use crate::shell::SessionObserver;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::screens::extensions::ui::{self, Variant};
use crate::shell::watch;
use crate::host::store::Store;
use crate::design::theme::Theme;

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| GreetingForm::new(model, window, cx)).into()
}

pub fn panel(model: Entity<Model>, cx: &mut App) -> AnyView {
    cx.new(|cx| GreetingHistory::new(model, cx)).into()
}

pub fn settings(model: Entity<Model>, cx: &mut App) -> AnyView {
    cx.new(|cx| GreetingSettings::new(model, cx)).into()
}

fn locale(store: &Store) -> String {
    store.locale().to_owned()
}

fn call_hello_plugin(model: &Entity<Model>, method: &str, input: Value, cx: &App) -> Task<Result<Value, String>> {
    model.read(cx).call("plugin", json!({ "id": "hello", "name": method, "input": input }), cx)
}

fn read_greeting_event(name: &str, payload: &Value) -> Option<(String, u64)> {
    if name != "plugin" || payload["id"] != "hello" || payload["name"] != "greeted" {
        return None;
    }
    let event = &payload["payload"];
    Some((event["name"].as_str().unwrap_or_default().to_owned(), event["count"].as_u64()?))
}

fn greeting_box(theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(12.))
        .p(px(16.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(theme.line_subtle)
        .bg(theme.surface)
}

struct GreetingForm {
    model: Entity<Model>,
    locale: String,
    name: Entity<InputState>,
    input_placeholder: &'static str,
    greeting_response: Option<Result<String, String>>,
    _subscriptions: [Subscription; 2],
}

impl GreetingForm {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let current_locale = locale(&model.read(cx).store);
        let name_input = cx.new(|cx| InputState::new(window, cx));
        let submit = cx.subscribe(&name_input, |this: &mut Self, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.greet(cx);
            }
        });
        let changes =
            watch(&model, cx, SessionObserver { sessions: false, read: locale, state: |this: &mut Self| &mut this.locale });
        Self {
            model,
            locale: current_locale,
            name: name_input,
            input_placeholder: "",
            greeting_response: None,
            _subscriptions: [submit, changes],
        }
    }

    fn greet(&mut self, cx: &mut Context<Self>) {
        let name = self.name.read(cx).value().to_string();
        let greeting_response = call_hello_plugin(&self.model, "greet", json!({ "name": name }), cx);
        self.greeting_response = None;
        cx.spawn(async move |this, cx| {
            let greeting_response = greeting_response.await.map(|value| value["text"].as_str().unwrap_or_default().to_owned());
            let _ = this.update(cx, |this, cx| {
                this.greeting_response = Some(greeting_response);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for GreetingForm {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.clone();
        ui::placeholder(&mut self.input_placeholder, &self.name, pick(&locale, "Nome", "Name"), WindowScope { window, cx });
        let form = div().flex().items_center().gap(px(8.)).child(div().w(px(224.)).child(Input::new(&self.name))).child(
            ui::button(
                "greet",
                pick(&locale, "Cumprimentar", "Greet"),
                ButtonStyle { variant: Variant::Primary, is_small: true, is_disabled: false, theme: &theme },
                cx.listener(|this, _, _, cx| this.greet(cx)),
            )
            .h(theme.control.xs),
        );
        let greeting_response = self.greeting_response.clone().map(|greeting_response| match greeting_response {
            Ok(text) => div().text_size(theme.text_md.size).child(text),
            Err(error) => ui::line(error, theme.error, &theme),
        });
        let content = div()
            .child(kit::page_header(pick(&locale, "Olá", "Hello"), &theme))
            .child(greeting_box(&theme).child(form).children(greeting_response));
        kit::page("hello", kit::READABLE_PAGE_WIDTH, content).bg(theme.app)
    }
}

struct GreetingHistory {
    locale: String,
    rows: Vec<SharedString>,
    _subscriptions: [Subscription; 2],
}

impl GreetingHistory {
    fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let events = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if let ModelEvent::Other(name, payload) = event
                && let Some((recipient, count)) = read_greeting_event(name, payload)
            {
                this.rows.push(format!("{count} · {recipient}").into());
                cx.notify();
            }
        });
        let changes =
            watch(&model, cx, SessionObserver { sessions: false, read: locale, state: |this: &mut Self| &mut this.locale });
        Self { locale: locale(&model.read(cx).store), rows: Vec::new(), _subscriptions: [events, changes] }
    }
}

impl Render for GreetingHistory {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let empty = pick(&self.locale, "Nenhum ainda", "None yet");
        div()
            .id("hello-panel")
            .size_full()
            .overflow_y_scroll()
            .p(px(12.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .when(self.rows.is_empty(), |this| this.child(div().text_color(theme.subtle).child(empty)))
            .children(self.rows.iter().map(|row| div().child(row.clone())))
    }
}

struct GreetingSettings {
    model: Entity<Model>,
    locale: String,
    count: u64,
    _subscriptions: [Subscription; 2],
}

impl GreetingSettings {
    fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let events = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if let ModelEvent::Other(name, payload) = event
                && let Some((_, count)) = read_greeting_event(name, payload)
            {
                this.count = count;
                cx.notify();
            }
        });
        let changes =
            watch(&model, cx, SessionObserver { sessions: false, read: locale, state: |this: &mut Self| &mut this.locale });
        let count = call_hello_plugin(&model, "count", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            if let Some(count) = count.await.ok().and_then(|response| response.as_u64()) {
                let _ = this.update(cx, |this, cx| {
                    this.count = count;
                    cx.notify();
                });
            }
        })
        .detach();
        Self { locale: locale(&model.read(cx).store), model, count: 0, _subscriptions: [events, changes] }
    }
}

impl GreetingSettings {
    fn reset_greeting_count(&mut self, cx: &mut Context<Self>) {
        let reset = call_hello_plugin(&self.model, "reset", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            if reset.await.is_ok() {
                let _ = this.update(cx, |this, cx| {
                    this.count = 0;
                    cx.notify();
                });
            }
        })
        .detach();
    }
}

impl Render for GreetingSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.clone();
        let count = format!("{} {}", self.count, pick(&locale, "cumprimentos", "greetings"));
        let reset = ui::button(
            "hello-reset",
            pick(&locale, "Zerar", "Reset"),
            ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme: &theme },
            cx.listener(|settings, _, _, cx| settings.reset_greeting_count(cx)),
        ).h(theme.control.xs);
        greeting_box(&theme)
            .child(div().font_weight(FontWeight::MEDIUM).child(pick(&locale, "Olá", "Hello")))
            .child(div().flex().items_center().gap(px(12.)).child(div().flex_1().min_w_0().child(count)).child(reset))
    }
}

#[cfg(test)]
mod tests {
    use super::read_greeting_event;
    use serde_json::json;

    #[test]
    fn reads_only_its_own_greetings() {
        let event = json!({"id": "hello", "name": "greeted", "payload": {"name": "Ana", "count": 2}});
        assert_eq!(read_greeting_event("plugin", &event), Some(("Ana".to_owned(), 2)));
        assert_eq!(read_greeting_event("toast", &event), None);
        assert_eq!(read_greeting_event("plugin", &json!({"id": "git", "name": "greeted", "payload": {"count": 1}})), None);
    }
}
