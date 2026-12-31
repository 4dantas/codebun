mod navigation;

mod documents;
mod draft;
mod frame;
mod inline;
mod options;
mod previews;
mod render;
pub(super) use render::{QuestionLayout, SubmitState, QueueStatus};
mod steps;
mod private_use;
use crate::shell::dialogs::questions::previews::PreviewContent;
use private_use::{PrivateUse, SecretMode, SecretStorage};
pub(crate) use private_use::{describe_scope as describe_secret_scope, normalize_secret_name, readable_destination};

#[cfg(test)]
mod tests;

use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{Dialogs, QuestionPreview};
use crate::design::i18n::pick;

use draft::{QuestionAnswer, collect_notes, render_answer_value};
pub(crate) use documents::DocumentViews;
pub use draft::{Advance, Drafts, QuestionDraft, edit, forget, saved};
pub(super) use draft::keep;
use frame::Frame;
pub(crate) use options::{OptionTitle, option_marker, option_titles};
use previews::{OptionPreview, PreviewItem, StepPreview};

pub fn reopen(id: &str, window: &mut Window, cx: &mut App) {
    if let Some(view) = Dialogs::in_window(window, cx) {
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
    #[serde(rename = "privateUse")]
    private_use: Option<PrivateUse>,
    #[serde(skip)]
    engine: String,
    #[serde(skip)]
    task_name: Option<String>,
}

impl Request {
    pub(super) fn is_visual(&self) -> bool {
        !self.is_secret() && self.questions.iter().any(|question| question.previews.iter().any(Option::is_some))
    }

    pub fn is_secret(&self) -> bool {
        self.kind.as_deref() == Some("secret")
    }
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    question: String,
    header: Option<String>,
    #[serde(default)]
    options: Vec<String>,
    suggest_first_option: Option<bool>,
    #[serde(default)]
    descriptions: Vec<Option<String>>,
    #[serde(default)]
    previews: Vec<Option<OptionPreview>>,
    #[serde(default)]
    preview_items: Vec<PreviewItem>,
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
    if let Some(notes) = collect_notes(&request.questions, answers) {
        payload["answer"]["notes"] = notes;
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

pub(super) struct QuestionDialog {
    pub request: Request,
    context: Option<AnyView>,
    previews: Vec<Option<StepPreview>>,
    is_context_open: bool,
    answers: Vec<QuestionAnswer>,
    controls: Vec<StepControls>,
    step: usize,
    quiet: bool,
    secret_mode: SecretMode,
    secret_storage: SecretStorage,
    body: FocusHandle,
    later: FocusHandle,
    back: FocusHandle,
    next: FocusHandle,
    _subscriptions: Vec<Subscription>,
}

pub(super) struct QuestionRequest<'a> {
    pub(super) request: Request,
    pub(super) quiet: bool,
    pub(super) locale: &'a str,
}

impl QuestionDialog {
    pub fn new(
        QuestionRequest { request, quiet, locale }: QuestionRequest<'_>,
        documents: &DocumentViews,
        window: &mut Window,
        cx: &mut Context<Dialogs>,
    ) -> Self {
        let mut subscriptions = Vec::new();
        let previews = request
            .questions
            .iter()
            .enumerate()
            .map(|(index, question)| build_step_preview((index, question), PreviewResources { locale, documents, subscriptions: &mut subscriptions }, window, cx))
            .collect::<Vec<_>>();
        let context = open_context(&request, documents, cx);
        let answers = vec![QuestionAnswer::default(); request.questions.len()];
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
                    subscriptions.push(cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| {
                        update_input(this, InputChange { index, event, value: input.read(cx).value() }, window, cx);
                    }));
                    Field::Secret(input)
                } else if question.options.is_empty() {
                    let input = cx.new(|cx| {
                        TextareaState::new(window, cx)
                            .placeholder(pick(locale, "Sua resposta…", "Your answer…"))
                            .rows(FREEFORM_ANSWER_ROWS)
                            .submit_on_enter(true)
                    });
                    subscriptions.push(cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| {
                        update_input(this, InputChange { index, event, value: input.read(cx).value() }, window, cx);
                    }));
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
                            update_input(this, InputChange { index, event, value: input.read(cx).value() }, window, cx);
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
        let secret_name = request.private_use.as_ref().and_then(|target| target.suggested_name()).map(|suggested| {
            let input = cx.new(|cx| InputState::new(window, cx).default_value(suggested.to_owned()));
            subscriptions.push(cx.subscribe_in(&input, window, |this, input, _: &InputEvent, window, cx| {
                if let Some(question) = &mut this.question {
                    question.secret_storage.name = input.read(cx).value().to_string();
                    window.refresh();
                }
            }));
            input
        });
        let (secret_mode, secret_storage) = SecretStorage::new(&request, secret_name);
        Self {
            answers,
            context,
            previews,
            is_context_open: false,
            request,
            controls,
            step: 0,
            quiet,
            secret_mode,
            secret_storage,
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
        if self.request.is_secret() || draft.questions != self.request.questions {
            return;
        }
        self.step = draft.step.min(self.controls.len().saturating_sub(1));
        self.answers = draft.answers;
        for (controls, answer) in self.controls.iter().zip(&self.answers) {
            match &controls.field {
                Field::Other(input) => input.update(cx, |input, cx| input.set_value(answer.text.clone(), window, cx)),
                Field::Free(input) => input.update(cx, |input, cx| input.set_value(answer.text.clone(), window, cx)),
                Field::None | Field::Secret(_) => {}
            }
        }
        for step in 0..self.answers.len() {
            self.show_note_of_choice(step, window, cx);
        }
    }

    pub(super) fn replace_request(&mut self, request: Request, documents: &DocumentViews, cx: &mut App) {
        if request.detail != self.request.detail {
            self.context = open_context(&request, documents, cx);
        }
        self.request = request;
    }

    pub fn initial_focus(&self, cx: &App) -> FocusHandle {
        let step = &self.controls[self.step];
        if self.quiet {
            self.body.clone()
        } else {
            self.chosen_option(self.step)
                .or_else(|| step.options.first().cloned())
                .or_else(|| step.field.focus_handle(cx))
                .unwrap_or_else(|| self.later.clone())
        }
    }

    pub fn answer(&self) -> Option<Value> {
        if self.request.is_secret() && self.request.private_use.is_some() {
            return self.private_answer();
        }
        answer(&self.request, &self.answers)
    }

    fn answered(&self, index: usize) -> bool {
        if self.request.is_secret() {
            return match self.request.private_use {
                Some(_) => self.private_answer().is_some(),
                None => has_secret(&self.answers[index]),
            };
        }
        render_answer_value(&self.request.questions[index], &self.answers[index]).is_some()
    }

    fn complete(&self) -> bool {
        (0..self.answers.len()).all(|index| self.answered(index))
    }

}

struct InputChange<'a> {
    index: usize,
    event: &'a InputEvent,
    value: SharedString,
}

fn update_input(
    presenter: &mut Dialogs,
    InputChange { index, event, value }: InputChange<'_>,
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
            answer.answer_freely();
            answer.text = value.to_string();
            cx.notify();
            window.refresh();
        }
        InputEvent::PressEnter { shift: false, .. } => {
            presenter.confirm_step(window, cx);
        }
        _ => {}
    }
}

pub(super) fn change_question(
    view: &WeakEntity<Dialogs>,
    window: &mut Window,
    cx: &mut App,
    change: impl FnOnce(&mut QuestionDialog, &mut Window, &mut Context<Dialogs>),
) {
    let _ = view.update(cx, |this, cx| {
        if let Some(question) = &mut this.question {
            change(question, window, cx);
            cx.notify();
        }
    });
    window.refresh();
}

fn open_context(request: &Request, documents: &DocumentViews, cx: &mut App) -> Option<AnyView> {
    (!request.is_secret() && !request.detail.is_empty()).then(|| documents.markdown(&request.detail, cx))
}

struct PreviewResources<'a> {
    locale: &'a str,
    documents: &'a DocumentViews,
    subscriptions: &'a mut Vec<Subscription>,
}

fn build_step_preview(
    (step, question): (usize, &Question),
    PreviewResources { locale, documents, subscriptions }: PreviewResources<'_>,
    window: &mut Window,
    cx: &mut Context<Dialogs>,
) -> Option<StepPreview> {
    if !question.previews.iter().any(Option::is_some) {
        return None;
    }
    let placeholder = pick(locale, "Descreva o ajuste que você quer nesta opção…", "Describe the change you want in this option…");
    let note = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
    subscriptions.push(cx.subscribe_in(&note, window, move |this, note, event: &InputEvent, window, cx| {
        match event {
            InputEvent::Change => {
                let Some(question) = &mut this.question else { return };
                let Some(choice) = question.chosen_index(step) else { return };
                let option = question.request.questions[step].options[choice].clone();
                question.answers[step].notes.insert(option, note.read(cx).value().to_string());
            }
            InputEvent::PressEnter { shift: false, .. } => this.confirm_step(window, cx),
            _ => {}
        }
    }));
    Some(StepPreview::new(PreviewContent { previews: &question.previews, items: &question.preview_items }, note, documents, cx))
}
