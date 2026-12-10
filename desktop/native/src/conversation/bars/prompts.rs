use gpui_kit::*;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::Input;
use gpui_kit::component::input::InputEvent;
use gpui_kit::component::input::InputState;
use crate::design::kit;
use crate::design::theme::Theme;
use serde_json::Value;
use serde_json::json;
use super::widgets::row;
use super::widgets::footer;
use super::widgets::approval;
use super::widgets::button;
use super::items_of;
use super::text_of;
use super::BarsView;
use gpui_kit::prelude::FluentBuilder as _;

impl BarsView {
    pub(super) fn reconcile(&self, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        approval(
            "TriangleAlert",
            self.label("reconcile.title"),
            self.label("reconcile.text"),
            theme,
        )
        .child(
            footer()
                .child(self.command_button("reconcile.inspect", "submit", json!({"text":"/reconcile"}), false, cx))
                .child(self.command_button(
                    "reconcile.confirm",
                    "submit",
                    json!({"text":"/reconcile confirm"}),
                    false,
                    cx,
                )),
        )
    }
    pub(super) fn login(&self, request: &Value, primary: bool, cx: &mut Context<Self>) -> Div {
        let engine = text_of(&request["engine"]);
        let theme = Theme::global(cx);
        let name = theme.agents.name(engine);
        let title = format!("{} {name}", self.label("login.lead"));
        let payload = json!({"engine":engine});
        let mark = theme.agents.icon(engine).map_or("LogIn", |icon| icon.path.as_ref());
        approval(mark, title, text_of(&request["message"]), theme).child(
            footer()
                .child(self.command_button("login.later", "loginDismiss", payload.clone(), false, cx))
                .child(self.command_button("login.signIn", "login", payload, primary, cx)),
        )
    }
    pub(super) fn plan(&self, primary: bool, cx: &mut Context<Self>) -> Div {
        let plan = &self.cards.plan;
        let goal = plan["recommendedMode"] == "goal";
        let title = text_of(&plan["goalObjective"]);
        let mut card_view = approval(
            "Sparkles",
            format!("{} {}", self.label("plan.ready"), title),
            text_of(&plan["summary"]),
            Theme::global(cx),
        )
        .child(self.label(if goal {
            "plan.recommendedGoal"
        } else {
            "plan.recommendedAuto"
        }));
        for (position, step) in items_of(&plan["steps"]).iter().enumerate() {
            card_view = card_view.child(format!("{}. {}", position + 1, text_of(&step["title"])));
        }
        card_view.child(
            footer()
                .child(self.command_button(
                    "plan.keepPlanning",
                    "planDecision",
                    json!({"mode":"stay","execute":false}),
                    false,
                    cx,
                ))
                .child(self.command_button(
                    "plan.approveAuto",
                    "planDecision",
                    json!({"mode":"auto","execute":true}),
                    primary && !goal,
                    cx,
                ))
                .child(self.command_button(
                    "plan.approveGoal",
                    "planDecision",
                    json!({"mode":"goal","objective":if title.is_empty(){text_of(&plan["summary"])}else{title},"execute":true}),
                    primary && goal,
                    cx,
                )),
        )
    }

    pub(super) fn permission(&mut self, request: &Value, primary: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = text_of(&request["id"]).to_owned();
        let questions = items_of(&request["questions"]);
        if questions.is_empty() {
            return approval(
                "ShieldQuestion",
                format!("{} {} {}", self.label("approval.lead"), text_of(&request["title"]), self.actor_badge(request)),
                text_of(&request["detail"]),
                Theme::global(cx),
            )
            .on_key_down(cx.listener({
                let id = id.clone();
                move |this, event: &KeyDownEvent, window, cx| {
                    if event.keystroke.key == "escape" {
                        this.run_command("answerPermission", json!({"id":id,"answer":{"allow":false}}), window, cx);
                        cx.stop_propagation();
                    }
                }
            }))
            .child(
                footer()
                    .child(self.command_button(
                        "permission.deny",
                        "answerPermission",
                        json!({"id":id,"answer":{"allow":false}}),
                        false,
                        cx,
                    ))
                    .child(self.command_button(
                        "permission.allow",
                        "answerPermission",
                        json!({"id":id,"answer":{"allow":true}}),
                        primary,
                        cx,
                    )),
            );
        }
        self.question_form(request, primary, window, cx)
    }

    fn question_input(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        let placeholder = self.label("permission.other");
        let state = self.questions.entry(id.to_owned()).or_default();
        state
            .input
            .get_or_insert_with(|| {
                let field = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
                let id = id.to_owned();
                state.typing = Some(cx.subscribe(&field, move |this, field, event: &InputEvent, cx| {
                    if !matches!(event, InputEvent::Change) {
                        return;
                    }
                    let Some(state) = this.questions.get_mut(&id) else {
                        return;
                    };
                    let filled = !field.read(cx).value().trim().is_empty();
                    if filled != state.has_text {
                        state.has_text = filled;
                        if filled {
                            state.selected.clear();
                        }
                        cx.notify();
                    }
                }));
                field
            })
            .clone()
    }

    fn answer_by_keyboard(
        id: String,
        question: &Value,
        total: usize,
        field: Entity<InputState>,
        cx: &mut Context<Self>,
    ) -> impl Fn(&KeyDownEvent, &mut Window, &mut App) + 'static {
        let options = items_of(&question["options"]).to_vec();
        let multiple = question["multiple"] == true;
        cx.listener(move |this, event: &KeyDownEvent, window, cx| {
            if event.keystroke.key == "escape" {
                this.run_command("answerPermission", json!({"id":id,"answer":{"allow":false}}), window, cx);
                cx.stop_propagation();
            } else if !field.focus_handle(cx).is_focused(window)
                && let Some(digit) = event.keystroke.key.parse::<usize>().ok().filter(|digit| (1..=9).contains(digit))
                && let Some(option) = options.get(digit - 1).and_then(Value::as_str)
            {
                this.choose(&id, option, multiple, total, window, cx);
                cx.stop_propagation();
            }
        })
    }

    fn question_footer(
        &self,
        id: String,
        position: String,
        can_continue: bool,
        primary: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let (open_id, skip_id) = (id.clone(), id.clone());
        let theme = Theme::global(cx).clone();
        footer()
            .child(div().flex_1().child(position))
            .child(
                button("open", self.label("permission.open"), false, &theme)
                    .on_click(move |_, window, cx| crate::shell::dialogs::questions::reopen(&open_id, window, cx)),
            )
            .child(
                button("decline", self.label("permission.skip"), false, &theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.advance(&skip_id, true, window, cx))),
            )
            .child(
                button("continue", self.label("approval.continue"), primary, &theme)
                    .disabled(!can_continue)
                    .when(can_continue, |control| {
                        control.on_click(cx.listener(move |this, _, window, cx| this.advance(&id, false, window, cx)))
                    }),
            )
    }

    fn question_form(&mut self, request: &Value, primary: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = text_of(&request["id"]).to_owned();
        let questions = items_of(&request["questions"]);
        let input = self.question_input(&id, window, cx);
        let state = &self.questions[&id];
        let index = state.index.min(questions.len() - 1);
        let question = &questions[index];
        let selected = state.selected.clone();
        let total = questions.len();
        let can_continue = items_of(&question["options"]).is_empty() || state.has_text || !selected.is_empty();
        let multiple = question["multiple"] == true;
        let theme = Theme::global(cx);
        let mut card_view = approval(
            "CircleHelp",
            format!("{} {} {}", self.label("question.lead"), text_of(&question["question"]), self.actor_badge(request)),
            text_of(&request["detail"]),
            theme,
        );
        for (position, option) in items_of(&question["options"]).iter().enumerate() {
            let option = text_of(option).to_owned();
            let id = id.clone();
            card_view = card_view.child(
                question_option(position, &option, selected.contains(&option), multiple, theme).on_click(cx.listener(
                    move |this, _, window, cx| {
                        this.choose(&id, &option, multiple, total, window, cx);
                    },
                )),
            );
        }
        card_view
            .on_key_down(Self::answer_by_keyboard(id.clone(), question, total, input.clone(), cx))
            .child(Input::new(&input))
            .child(self.question_footer(id, format!("{}/{}", index + 1, total), can_continue, primary, cx))
    }

    fn actor_badge(&self, request: &Value) -> String {
        if request["actorId"] == self.cards.main_id {
            return String::new();
        }
        text_of(&request["actorId"]).chars().take(12).collect()
    }

    fn choose(
        &mut self,
        id: &str,
        option: &str,
        multiple: bool,
        total: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.questions.get_mut(id) else {
            return;
        };
        if multiple && state.selected.iter().any(|chosen| chosen == option) {
            state.selected.retain(|chosen| chosen != option);
        } else {
            if !multiple {
                state.selected.clear();
            }
            state.selected.push(option.into());
        }
        if let Some(field) = &state.input {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        }
        if total == 1 && !multiple {
            self.advance(id, false, window, cx)
        } else {
            cx.notify();
        }
    }

    fn advance(&mut self, id: &str, skip: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(permission) = items_of(&self.cards.permissions).iter().find(|permission| permission["id"] == id) else {
            return;
        };
        let questions = items_of(&permission["questions"]);
        let Some(state) = self.questions.get_mut(id) else {
            return;
        };
        let Some(question) = questions.get(state.index) else {
            return;
        };
        if !skip {
            let typed = state
                .input
                .as_ref()
                .map(|field| field.read(cx).value().trim().to_owned())
                .unwrap_or_default();
            let answer = if typed.is_empty() {
                state.selected.join(", ")
            } else {
                state.typed = Some(typed.clone());
                typed
            };
            if !answer.is_empty() {
                state.answers.insert(text_of(&question["question"]).into(), answer.into());
            } else if !items_of(&question["options"]).is_empty() {
                return;
            }
        }
        if state.index + 1 == questions.len() {
            let mut answer = json!({"allow":!state.answers.is_empty(),"answers":state.answers});
            if let Some(text) = &state.typed {
                answer["text"] = json!(text);
            }
            self.run_command("answerPermission", json!({"id":id,"answer":answer}), window, cx);
        } else {
            state.index += 1;
            state.selected.clear();
            state.input = None;
            state.typing = None;
            state.has_text = false;
            cx.notify();
        }
    }
}

fn question_option(position: usize, label: &str, checked: bool, multiple: bool, theme: &Theme) -> Stateful<Div> {
    let control = row()
        .size(px(16.))
        .justify_center()
        .border_1()
        .flex_shrink_0()
        .when(multiple, |el| el.rounded(theme.radius_sm))
        .when(!multiple, |el| el.rounded_full())
        .border_color(if checked { theme.accent } else { theme.line_strong })
        .bg(if checked { theme.accent } else { theme.surface })
        .when(checked, |el| {
            el.child(kit::icon("Check", theme.icon.xs, theme.on_accent))
        });
    let hover = theme.hover;
    row()
        .id(("option", position))
        .focusable()
        .tab_stop(true)
        .aria_label(label.to_owned())
        .gap(px(8.))
        .cursor_pointer()
        .rounded(theme.radius)
        .border_1()
        .border_color(if checked { theme.accent } else { theme.line_subtle })
        .bg(if checked { theme.chrome } else { theme.raised.opacity(0.5) })
        .hover(move |el| el.bg(hover))
        .px(px(10.))
        .py(px(6.))
        .child(control)
        .child(div().flex_1().child(label.to_owned()))
        .when(position < 9, |el| {
            el.child(
                div()
                    .font_family(theme.mono.clone())
                    .text_color(theme.subtle)
                    .child((position + 1).to_string()),
            )
        })
}
