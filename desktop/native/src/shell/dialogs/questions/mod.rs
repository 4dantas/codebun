mod render;

#[cfg(test)]
mod tests;

use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{Dialogs, Windows};
use crate::design::i18n::pick;

pub fn reopen(id: &str, window: &mut Window, cx: &mut App) {
    let view = cx
        .try_global::<Windows>()
        .and_then(|windows| windows.0.get(&window.window_handle().window_id()))
        .and_then(WeakEntity::upgrade);
    if let Some(view) = view {
        view.update(cx, |this, cx| this.reopen(id, window, cx));
    }
}

#[derive(Clone, PartialEq, Deserialize)]
pub(super) struct Request {
    pub id: String,
    #[serde(rename = "actorId")]
    actor_id: String,
    pub title: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    pub questions: Vec<Question>,
    kind: Option<String>,
    #[serde(skip)]
    engine: String,
    #[serde(skip)]
    task_name: Option<String>,
}

impl Request {
    pub fn is_secret(&self) -> bool {
        self.kind.as_deref() == Some("secret")
    }
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Question {
    question: String,
    header: Option<String>,
    #[serde(default)]
    options: Vec<String>,
    #[serde(default)]
    descriptions: Vec<Option<String>>,
    #[serde(default)]
    multiple: bool,
    allows_other_answer: Option<bool>,
}

impl Question {
    fn accepts_other(&self) -> bool {
        self.options.is_empty() || self.allows_other_answer != Some(false)
    }
}

pub(super) fn pending(snapshot: &Value, agents: &crate::design::agents::Agents) -> Vec<Request> {
    snapshot["permissions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|permission| {
            permission["questions"]
                .as_array()
                .is_some_and(|questions| !questions.is_empty())
        })
        .filter_map(|permission| Request::deserialize(permission).ok())
        .map(|mut request| {
            let task = snapshot["tasks"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|task| task["id"].as_str() == Some(&request.actor_id));
            request.engine = task
                .and_then(|task| task["engine"].as_str())
                .or_else(|| snapshot["principal"]["engine"].as_str())
                .or_else(|| agents.ids().first().map(|engine| engine.as_str()))
                .unwrap_or_default()
                .to_owned();
            request.task_name = task.map(|task| {
                let name = task["name"]
                    .as_str()
                    .and_then(|name| name.split_whitespace().next())
                    .unwrap_or_else(|| fallback_name(&request.actor_id));
                match task["model"].as_str().filter(|model| !model.is_empty()) {
                    Some(model) => format!("{name} ({model})"),
                    None => name.to_owned(),
                }
            });
            request
        })
        .collect()
}

const FALLBACK_NAME_HASH_SEED: u32 = 2_166_136_261;
const FALLBACK_NAME_HASH_MULTIPLIER: u32 = 16_777_619;
const FREEFORM_ANSWER_ROWS: usize = 3;

fn fallback_name(id: &str) -> &'static str {
    const NAMES: [&str; 32] = [
        "Alex", "Ari", "Bento", "Bia", "Caio", "Clara", "Davi", "Dora", "Eli", "Eva", "Flora",
        "Gael", "Hugo", "Iara", "Ivo", "Jade", "Lia", "Lina", "Luca", "Luna", "Maia", "Mila",
        "Nara", "Nico", "Noa", "Otto", "Ravi", "Rita", "Rosa", "Theo", "Tina", "Yuri",
    ];
    let hash = id.encode_utf16().fold(FALLBACK_NAME_HASH_SEED, |hash, code_unit| {
        (hash ^ u32::from(code_unit)).wrapping_mul(FALLBACK_NAME_HASH_MULTIPLIER)
    });
    NAMES[hash as usize % NAMES.len()]
}

#[derive(Default)]
struct QuestionAnswer {
    options: Vec<String>,
    custom: bool,
    text: String,
}

fn render_answer_value(question: &Question, answer: &QuestionAnswer) -> Option<String> {
    if question.options.is_empty() || answer.custom {
        let answer_text = answer.text.trim();
        return (question.accepts_other() && !answer_text.is_empty()).then(|| answer_text.to_owned());
    }
    let mut picked = answer
        .options
        .iter()
        .filter(|option| !option.is_empty() && question.options.contains(option));
    if question.multiple {
        let picked = picked.cloned().collect::<Vec<_>>();
        (!picked.is_empty()).then(|| picked.join(", "))
    } else {
        picked.next().cloned()
    }
}

fn answer(request: &Request, answers: &[QuestionAnswer]) -> Option<Value> {
    if request.is_secret() {
        let [answer] = answers else { return None };
        return has_secret(answer).then(|| {
            json!({"id": request.id, "answer": {"allow": true, "secret": answer.text}})
        });
    }
    if answers.is_empty() || request.questions.len() != answers.len() {
        return None;
    }
    let answers_by_question = request
        .questions
        .iter()
        .zip(answers)
        .map(|(question, answer)| {
            Some((
                question.question.clone(),
                Value::String(render_answer_value(question, answer)?),
            ))
        })
        .collect::<Option<Map<_, _>>>()?;
    let mut payload = json!({"id": request.id, "answer": {"allow": true, "answers": answers_by_question}});
    if let ([question], [answer]) = (request.questions.as_slice(), answers)
        && (question.options.is_empty() || answer.custom)
    {
        payload["answer"]["text"] = Value::String(answer.text.trim().to_owned());
    }
    Some(payload)
}

fn has_secret(answer: &QuestionAnswer) -> bool {
    !answer.text.trim().is_empty() && !answer.text.contains(['\r', '\n'])
}

enum Field {
    None,
    Other(Entity<InputState>),
    Secret(Entity<InputState>),
    Free(Entity<TextareaState>),
}

impl Field {
    fn focus_handle(&self, cx: &App) -> Option<FocusHandle> {
        match self {
            Self::None => None,
            Self::Other(input) | Self::Secret(input) => Some(input.focus_handle(cx)),
            Self::Free(input) => Some(input.focus_handle(cx)),
        }
    }
}

struct StepControls {
    chip: FocusHandle,
    options: Vec<FocusHandle>,
    field: Field,
}

pub(super) struct QuestionDraft {
    questions: Vec<Question>,
    answers: Vec<QuestionAnswer>,
    step: usize,
}

impl QuestionDraft {
    pub(super) fn matches(&self, request: &Request) -> bool {
        !request.is_secret() && self.questions == request.questions
    }
}

pub(super) struct QuestionDialog {
    pub request: Request,
    answers: Vec<QuestionAnswer>,
    controls: Vec<StepControls>,
    step: usize,
    quiet: bool,
    body: FocusHandle,
    later: FocusHandle,
    back: FocusHandle,
    next: FocusHandle,
    _subscriptions: Vec<Subscription>,
}

impl QuestionDialog {
    pub fn new(
        request: Request,
        quiet: bool,
        locale: &str,
        window: &mut Window,
        cx: &mut Context<Dialogs>,
    ) -> Self {
        let mut subscriptions = Vec::new();
        let controls = request
            .questions
            .iter()
            .enumerate()
            .map(|(index, question)| {
                let field = if request.is_secret() {
                    let input = cx.new(|cx| {
                        InputState::new(window, cx)
                            .masked(true)
                            .placeholder(pick(locale, "Digite o segredo…", "Enter the secret…"))
                    });
                    subscriptions.push(cx.subscribe_in(
                        &input,
                        window,
                        move |this, input, event: &InputEvent, window, cx| {
                            update_input(this, index, event, input.read(cx).value(), window, cx);
                        },
                    ));
                    Field::Secret(input)
                } else if question.options.is_empty() {
                    let input = cx.new(|cx| {
                        TextareaState::new(window, cx)
                            .placeholder(pick(locale, "Sua resposta…", "Your answer…"))
                            .rows(FREEFORM_ANSWER_ROWS)
                            .submit_on_enter(true)
                    });
                    subscriptions.push(cx.subscribe_in(
                        &input,
                        window,
                        move |this, input, event: &InputEvent, window, cx| {
                            update_input(this, index, event, input.read(cx).value(), window, cx);
                        },
                    ));
                    Field::Free(input)
                } else if question.accepts_other() {
                    let input = cx.new(|cx| {
                        InputState::new(window, cx).placeholder(pick(
                            locale,
                            "Outra resposta…",
                            "Another answer…",
                        ))
                    });
                    subscriptions.push(cx.subscribe_in(
                        &input,
                        window,
                        move |this, input, event: &InputEvent, window, cx| {
                            update_input(this, index, event, input.read(cx).value(), window, cx);
                        },
                    ));
                    Field::Other(input)
                } else {
                    Field::None
                };
                StepControls {
                    chip: cx.focus_handle(),
                    options: question.options.iter().map(|_| cx.focus_handle()).collect(),
                    field,
                }
            })
            .collect();
        Self {
            answers: request.questions.iter().map(|_| QuestionAnswer::default()).collect(),
            request,
            controls,
            step: 0,
            quiet,
            body: cx.focus_handle(),
            later: cx.focus_handle(),
            back: cx.focus_handle(),
            next: cx.focus_handle(),
            _subscriptions: subscriptions,
        }
    }

    pub(super) fn into_draft(self) -> QuestionDraft {
        QuestionDraft { questions: self.request.questions, answers: self.answers, step: self.step }
    }

    pub(super) fn restore_draft(&mut self, draft: QuestionDraft, window: &mut Window, cx: &mut App) {
        if !draft.matches(&self.request) {
            return;
        }
        self.step = draft.step;
        self.answers = draft.answers;
        for (controls, answer) in self.controls.iter().zip(&self.answers) {
            match &controls.field {
                Field::Other(input) => input.update(cx, |input, cx| input.set_value(answer.text.clone(), window, cx)),
                Field::Free(input) => input.update(cx, |input, cx| input.set_value(answer.text.clone(), window, cx)),
                Field::None | Field::Secret(_) => {}
            }
        }
    }

    pub fn initial_focus(&self, cx: &App) -> FocusHandle {
        let step = &self.controls[self.step];
        if self.quiet {
            self.body.clone()
        } else if self.controls.len() > 1 {
            step.chip.clone()
        } else {
            step.options
                .first()
                .cloned()
                .or_else(|| step.field.focus_handle(cx))
                .unwrap_or_else(|| self.later.clone())
        }
    }

    pub fn answer(&self) -> Option<Value> {
        answer(&self.request, &self.answers)
    }

    fn answered(&self, index: usize) -> bool {
        if self.request.is_secret() {
            return has_secret(&self.answers[index]);
        }
        render_answer_value(&self.request.questions[index], &self.answers[index]).is_some()
    }

    fn complete(&self) -> bool {
        (0..self.answers.len()).all(|index| self.answered(index))
    }

    fn go(&mut self, step: usize, window: &mut Window, cx: &mut App) {
        if step != self.step && step < self.answers.len() {
            let previous = &self.controls[self.step];
            let focus_was_in_step = previous
                .options
                .iter()
                .any(|focus| focus.is_focused(window))
                || previous
                    .field
                    .focus_handle(cx)
                    .is_some_and(|focus| focus.is_focused(window));
            let nav_focus_will_be_lost = (step == 0 && self.back.is_focused(window))
                || (step + 1 == self.answers.len() && self.next.is_focused(window));
            self.step = step;
            if focus_was_in_step || nav_focus_will_be_lost {
                let current = &self.controls[step];
                current
                    .options
                    .first()
                    .cloned()
                    .or_else(|| current.field.focus_handle(cx))
                    .unwrap_or_else(|| current.chip.clone())
                    .focus(window, cx);
            }
            window.refresh();
        }
    }

    fn select(&mut self, index: usize, window: &mut Window, cx: &mut App) {
        let question = &self.request.questions[self.step];
        let Some(option) = question.options.get(index) else {
            return;
        };
        let answer = &mut self.answers[self.step];
        answer.custom = false;
        if question.multiple {
            if let Some(at) = answer.options.iter().position(|selected| selected == option) {
                answer.options.remove(at);
            } else {
                answer.options.push(option.clone());
            }
        } else {
            answer.options = vec![option.clone()];
            if self.step + 1 < self.answers.len() {
                let next = (self.step + 1..self.answers.len()).find(|index| !self.answered(*index));
                self.go(next.unwrap_or(self.step + 1), window, cx);
            }
        }
        window.refresh();
    }

}

fn update_input(
    presenter: &mut Dialogs,
    index: usize,
    event: &InputEvent,
    value: SharedString,
    window: &mut Window,
    cx: &mut Context<Dialogs>,
) {
    if presenter.modal.is_some() {
        return;
    }
    let Some(question) = &mut presenter.question else {
        return;
    };
    if question.step != index {
        return;
    }
    match event {
        InputEvent::Focus | InputEvent::Change => {
            let answer = &mut question.answers[index];
            answer.custom = true;
            answer.text = value.to_string();
            window.refresh();
        }
        InputEvent::PressEnter { shift: false, .. } => {
            if question.complete() {
                presenter.submit(window, cx);
            } else if question.answered(index) {
                question.go(index + 1, window, cx);
            }
        }
        _ => {}
    }
}
