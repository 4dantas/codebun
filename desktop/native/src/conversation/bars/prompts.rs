use crate::conversation::bars::PromptCommand;
use gpui_kit::*;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::Input;
use gpui_kit::component::input::InputEvent;
use gpui_kit::component::input::InputState;
use crate::design::kit;
use crate::design::i18n::pick;
use crate::design::theme::Theme;
use serde_json::Value;
use serde_json::json;
use super::widgets::row;
use super::widgets::footer;
use super::widgets::approval;
use super::widgets::button;
use super::items_of;
use super::text_of;
use super::AnswerField;
use super::BarsView;
use crate::conversation::chat::markdown::MarkdownView;
use crate::shell::dialogs::questions::{self, Advance, QuestionDraft};
use crate::shell::dialogs::Dialogs;
use gpui_kit::prelude::FluentBuilder as _;

const PLAN_SUMMARY_MAX_HEIGHT: Pixels = px(160.);

struct KeyboardQuestion<'a> {
    id: String,
    question: &'a Value,
    total: usize,
}

struct QuestionNavigation {
    id: String,
    position: (usize, usize),
    can_continue: bool,
    primary: bool,
}

struct QuestionSelection<'a> {
    id: &'a str,
    option: &'a str,
    multiple: bool,
    total: usize,
}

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
                .child(self.command_button(PromptCommand { key: "reconcile.inspect", name: "submit", input: json!({"text":"/reconcile"}), primary: false }, cx))
                .child(self.command_button(
                    PromptCommand { key: "reconcile.confirm",
                    name: "submit",
                    input: json!({"text":"/reconcile confirm"}),
                    primary: false },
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
                .child(self.command_button(
                    PromptCommand { key: "login.later", name: "loginDismiss", input: payload.clone(), primary: false },
                    cx,
                ))
                .child(self.command_button(PromptCommand { key: "login.signIn", name: "login", input: payload, primary }, cx)),
        )
    }
    fn plan_summary_view(&mut self, summary: &str, cx: &mut Context<Self>) -> Entity<MarkdownView> {
        if let Some((shown, view)) = &self.plan_summary
            && shown == summary
        {
            return view.clone();
        }
        let view = cx.new(|cx| MarkdownView::new(summary, cx).with_model(&self.model));
        self.plan_summary = Some((summary.to_owned(), view.clone()));
        view
    }

    fn proposed_step(&self, number: usize, step: &Value, cx: &App) -> Div {
        let status = match text_of(&step["status"]) {
            "done" => Some("goal.complete"),
            "blocked" => Some("goal.blocked"),
            "in_progress" => Some("goal.step.in_progress"),
            _ => None,
        };
        let state = status.map(|key| format!(" · {}", self.label(key))).unwrap_or_default();
        div()
            .child(format!("{number}. {}{state}", text_of(&step["title"])))
            .children(step["note"].as_str().map(|note| div().text_color(Theme::global(cx).muted).child(note.to_owned())))
    }

    pub(super) fn plan(&mut self, primary: bool, cx: &mut Context<Self>) -> Div {
        let summary = text_of(&self.cards.plan["summary"]).to_owned();
        let summary_view = self.plan_summary_view(&summary, cx);
        let plan = &self.cards.plan;
        let goal = plan["recommendedMode"] == "goal";
        let title = text_of(&plan["goalObjective"]);
        let decision = |mode: &str| json!({"proposalId":plan["id"],"mode":mode,"execute":mode != "stay"});
        let mut card_view = approval("Sparkles", self.label("plan.ready"), "", Theme::global(cx))
        .when(!title.is_empty(), |card| {
            card.child(div().font_weight(FontWeight::MEDIUM).child(title.to_owned()))
        })
        .child(div().id("plan-summary").max_h(PLAN_SUMMARY_MAX_HEIGHT).overflow_y_scroll().child(summary_view))
        .child(self.label(if goal {
            "plan.recommendedGoal"
        } else {
            "plan.recommendedAuto"
        }));
        for (position, step) in items_of(&plan["steps"]).iter().enumerate() {
            card_view = card_view.child(self.proposed_step(position + 1, step, cx));
        }
        card_view.child(
            footer()
                .child(self.command_button(
                    PromptCommand { key: "plan.keepPlanning", name: "planDecision", input: decision("stay"), primary: false },
                    cx,
                ))
                .child(self.command_button(
                    PromptCommand {
                        key: "plan.approveAuto",
                        name: "planDecision",
                        input: decision("auto"),
                        primary: primary && !goal,
                    },
                    cx,
                ))
                .child(self.command_button(
                    PromptCommand {
                        key: "plan.approveGoal",
                        name: "planDecision",
                        input: decision("goal"),
                        primary: primary && goal,
                    },
                    cx,
                )),
        )
    }

    fn permission_details(&self, card: Div, request: &Value, cx: &Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let locale = &self.cards.locale;
        let operation = &request["operation"];
        let key = format!("operation-{}", text_of(&request["id"]));
        let expanded = !self.folded.contains(&key);
        let mut fields = div().flex().flex_col().gap(px(4.));
        let mut first = None;
        for (name, label) in [
            ("command", pick(locale, "Comando", "Command")),
            ("file", pick(locale, "Arquivo", "File")),
            ("directory", pick(locale, "Diretório", "Directory")),
            ("scope", pick(locale, "Escopo", "Scope")),
        ] {
            let Some(content) = operation[name].as_str().filter(|text| !text.is_empty()) else { continue };
            first.get_or_insert(content);
            fields = fields.child(div().text_size(theme.text_xs.size).text_color(theme.muted).child(label))
                .child(div().font_family(theme.mono.clone()).child(content.to_owned()));
        }
        let Some(summary) = first else { return card };
        let label = pick(locale, "Mostrar ou ocultar detalhes", "Show or hide details");
        let toggle = kit::focusable_choice(row().id("operation-toggle"), label, expanded, theme)
            .cursor_pointer().gap(px(6.)).text_color(theme.accent)
            .child(super::widgets::chevron(expanded, theme))
            .child(div().min_w_0().truncate().child(if expanded { label } else { summary }.to_owned()))
            .on_click(cx.listener(move |this, _, _, cx| this.toggle(&key, cx)));
        card.child(toggle).when(expanded, |card| {
            let details = div().id("operation-fields").max_h(PLAN_SUMMARY_MAX_HEIGHT).overflow_y_scroll()
                .rounded(theme.radius_md).bg(theme.raised).p(px(8.)).child(fields);
            card.child(crate::conversation::motion::reveal(div().child(details), "operation", cx))
        })
    }

    pub(super) fn permission(&mut self, request: &Value, primary: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = text_of(&request["id"]).to_owned();
        let questions = items_of(&request["questions"]);
        if questions.is_empty() {
            let card = approval(
                "ShieldQuestion",
                format!("{} {} {}", self.label("approval.lead"), text_of(&request["title"]), self.actor_badge(request)),
                text_of(&request["detail"]),
                Theme::global(cx),
            );
            return self.permission_details(card, request, cx)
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
                        PromptCommand { key: "permission.deny",
                        name: "answerPermission",
                        input: json!({"id":id,"answer":{"allow":false}}),
                        primary: false },
                        cx,
                    ))
                    .child(self.command_button(
                        PromptCommand { key: "permission.allow",
                        name: "answerPermission",
                        input: json!({"id":id,"answer":{"allow":true}}),
                        primary },
                        cx,
                    )),
            );
        }
        if let Some(dialogs) = Dialogs::in_window(window, cx)
            && dialogs.read(cx).has_visual_request(&id)
        {
            return dialogs.read(cx).visual_card(&id, &dialogs.downgrade(), window, cx)
                .unwrap_or_else(|| self.deferred_visual_question(&id, questions, cx));
        }
        self.question_form(request, primary, window, cx)
    }

    fn answer_field(&mut self, id: &str, step: usize, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        if let Some(field) = self.answer_fields.get(id).filter(|field| field.step == step) {
            return field.input.clone();
        }
        let placeholder = self.label("permission.other");
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let owner = id.to_owned();
        let _typing = cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
            if !matches!(event, InputEvent::Change) {
                return;
            }
            let text = input.read(cx).value().to_string();
            this.edit_draft(&owner, cx, |draft| {
                if !text.trim().is_empty() || !draft.typed().is_empty() {
                    draft.type_answer(text);
                }
            });
            cx.notify();
        });
        self.answer_fields.insert(id.to_owned(), AnswerField { step, input: input.clone(), _typing });
        input
    }

    fn edit_draft<Outcome>(
        &self,
        id: &str,
        cx: &mut Context<Self>,
        apply: impl FnOnce(&mut QuestionDraft) -> Outcome,
    ) -> Option<Outcome> {
        if self.answering.contains(id) {
            return None;
        }
        let request = items_of(&self.cards.permissions).iter().find(|request| request["id"] == id)?;
        questions::edit(id, &request["questions"], cx, apply)
    }

    fn answer_by_keyboard(
        KeyboardQuestion { id, question, total }: KeyboardQuestion<'_>,
        field: Entity<InputState>,
        cx: &mut Context<Self>,
    ) -> impl Fn(&KeyDownEvent, &mut Window, &mut App) + 'static {
        let options = items_of(&question["options"]).to_vec();
        let multiple = question["multiple"] == true;
        cx.listener(move |this, event: &KeyDownEvent, window, cx| {
            if event.keystroke.key == "escape" {
                this.decline(&id, window, cx);
                cx.stop_propagation();
            } else if !field.focus_handle(cx).is_focused(window)
                && let Some(digit) = event.keystroke.key.parse::<usize>().ok().filter(|digit| (1..=9).contains(digit))
                && let Some(option) = options.get(digit - 1).and_then(Value::as_str)
            {
                this.choose(QuestionSelection { id: &id, option, multiple, total }, window, cx);
                cx.stop_propagation();
            }
        })
    }

    fn deferred_visual_question(&self, request_id: &str, questions: &[Value], cx: &mut Context<Self>) -> Div {
        let step = questions::saved(request_id, cx).map_or(0, QuestionDraft::step).min(questions.len() - 1);
        let prompt = text_of(&questions[step]["question"]);
        let caption = if questions.len() > 1 { format!("{}/{}  {prompt}", step + 1, questions.len()) } else { prompt.to_owned() };
        let row = super::widgets::card(Theme::global(cx)).p(px(8.)).flex().items_center().gap(px(6.))
            .child(div().flex_1().min_w_0().truncate().child(caption));
        self.question_actions(row, request_id, questions.len(), cx)
    }

    fn question_footer(
        &self,
        QuestionNavigation { id, position, can_continue, primary }: QuestionNavigation,
        cx: &mut Context<Self>,
    ) -> Div {
        let theme = Theme::global(cx).clone();
        let (index, total) = position;
        let row = footer().child(div().flex_1().child(format!("{}/{total}", index + 1)));
        self.question_actions(row, &id, total, cx)
            .child(
                button("continue", self.label("approval.continue"), primary, &theme)
                    .disabled(!can_continue)
                    .when(can_continue, |control| {
                        control.on_click(cx.listener(move |this, _, window, cx| this.advance(&id, false, window, cx)))
                    }),
            )
    }

    fn question_actions(&self, row: Div, id: &str, total: usize, cx: &mut Context<Self>) -> Div {
        let (open_id, decline_id, skip_id) = (id.to_owned(), id.to_owned(), id.to_owned());
        let theme = Theme::global(cx).clone();
        row
            .child(
                button("open", self.label("permission.open"), false, &theme)
                    .on_click(move |_, window, cx| crate::shell::dialogs::questions::reopen(&open_id, window, cx)),
            )
            .child(
                button("decline", self.label("permission.decline"), false, &theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.decline(&decline_id, window, cx))),
            )
            .when(total > 1, |footer| {
                footer.child(
                    button("skip", self.label("permission.skip"), false, &theme)
                        .on_click(cx.listener(move |this, _, window, cx| this.advance(&skip_id, true, window, cx))),
                )
            })
    }

    fn question_form(&mut self, request: &Value, primary: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = text_of(&request["id"]).to_owned();
        let questions = items_of(&request["questions"]);
        let (step, selected, typed) = questions::saved(&id, cx)
            .map(|draft| (draft.step(), draft.chosen().to_vec(), draft.typed().to_owned()))
            .unwrap_or_default();
        let index = step.min(questions.len() - 1);
        let question = &questions[index];
        let input = self.answer_field(&id, index, window, cx);
        if input.read(cx).value().as_ref() != typed {
            input.update(cx, |field, cx| field.set_value(typed.clone(), window, cx));
        }
        let total = questions.len();
        let can_continue =
            items_of(&question["options"]).is_empty() || !typed.trim().is_empty() || !selected.is_empty();
        let multiple = question["multiple"] == true;
        let theme = Theme::global(cx);
        let mut card_view = approval(
            "CircleHelp",
            format!("{} {} {}", self.label("question.lead"), text_of(&question["question"]), self.actor_badge(request)),
            text_of(&request["detail"]),
            theme,
        );
        card_view = self.permission_details(card_view, request, cx);
        let options = items_of(&question["options"]).iter().map(text_of);
        let titles = questions::option_titles(options, question["suggestFirstOption"] != false, &self.cards.locale);
        for (position, title) in titles.into_iter().enumerate() {
            let option = title.option.to_owned();
            let id = id.clone();
            card_view = card_view.child(
                question_option(OptionLabel { position, title, checked: selected.contains(&option), multiple }, theme)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.choose(QuestionSelection { id: &id, option: &option, multiple, total }, window, cx);
                    },
                )),
            );
        }
        card_view
            .on_key_down(Self::answer_by_keyboard(KeyboardQuestion { id: id.clone(), question, total }, input.clone(), cx))
            .when(question["allowsOtherAnswer"] != false || items_of(&question["options"]).is_empty(), |card| {
                card.child(Input::new(&input).disabled(self.answering.contains(&id)))
            })
            .child(self.question_footer(QuestionNavigation { id, position: (index, total), can_continue, primary }, cx))
    }

    fn actor_badge(&self, request: &Value) -> String {
        if request["actorId"] == self.cards.main_id {
            return String::new();
        }
        text_of(&request["actorId"]).chars().take(12).collect()
    }

    fn choose(
        &mut self,
        QuestionSelection { id, option, multiple, total }: QuestionSelection<'_>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.edit_draft(id, cx, |draft| draft.pick(option)).is_none() {
            return;
        }
        if let Some(field) = self.answer_fields.get(id) {
            field.input.update(cx, |field, cx| field.set_value("", window, cx));
        }
        if total == 1 && !multiple {
            self.advance(id, false, window, cx)
        } else {
            cx.notify();
        }
    }

    fn decline(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.send_answer(id, json!({"allow":false}), window, cx);
    }

    pub(super) fn send_answer(&mut self, id: &str, answer: Value, window: &mut Window, cx: &mut Context<Self>) {
        if !self.answering.insert(id.to_owned()) {
            return;
        }
        self.composer.update(cx, |composer, cx| composer.focus(window, cx));
        let call = self.model.read(cx).call("answerPermission", json!({"id":id,"answer":answer}), cx);
        let id = id.to_owned();
        cx.spawn_in(window, async move |this, cx| {
            let sent = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.answering.remove(&id);
                match sent {
                    Ok(_) => {
                        this.answer_fields.remove(&id);
                        questions::forget(&id, cx);
                    }
                    Err(error) => crate::shell::toast_error(error, window, cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn advance(&mut self, id: &str, skip: bool, window: &mut Window, cx: &mut Context<Self>) {
        match self.edit_draft(id, cx, |draft| draft.advance(skip)) {
            Some(Advance::Finished(answer)) => self.send_answer(id, answer, window, cx),
            Some(Advance::Moved) => cx.notify(),
            Some(Advance::Stay) | None => {}
        }
    }
}

struct OptionLabel<'a> {
    position: usize,
    title: questions::OptionTitle<'a>,
    checked: bool,
    multiple: bool,
}

fn question_option(OptionLabel { position, title, checked, multiple }: OptionLabel<'_>, theme: &Theme) -> Stateful<Div> {
    let control = questions::option_marker(multiple, checked, theme);
    let hover = theme.hover;
    row()
        .id(("option", position))
        .focusable()
        .tab_stop(true)
        .aria_label(title.accessible_label())
        .gap(px(8.))
        .cursor_pointer()
        .rounded(theme.radius)
        .border_1()
        .border_color(if checked { theme.accent } else { theme.line })
        .bg(if checked { theme.chrome } else { theme.raised.opacity(0.5) })
        .hover(move |el| el.bg(hover))
        .px(px(8.))
        .py(px(6.))
        .child(control)
        .child(title.render_title(theme).flex_1().min_w_0())
        .when(position < 9, |el| el.child(crate::design::key_badge::keys(&(position + 1).to_string(), theme)))
}
