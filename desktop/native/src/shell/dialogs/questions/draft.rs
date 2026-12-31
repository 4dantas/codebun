use std::collections::HashMap;

use gpui_kit::{App, BorrowAppContext as _, Global};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::Question;

#[derive(Default)]
pub struct Drafts(HashMap<String, QuestionDraft>);

impl Global for Drafts {}

#[derive(Clone, Default)]
pub(super) struct QuestionAnswer {
    pub(super) options: Vec<String>,
    pub(super) custom: bool,
    pub(super) text: String,
    pub(super) notes: HashMap<String, String>,
}

impl QuestionAnswer {
    pub(super) fn has_picked(&self, option: &str) -> bool {
        !self.custom && self.options.iter().any(|picked| picked == option)
    }

    fn describe_notes(&self) -> Option<String> {
        if self.custom {
            return None;
        }
        let noted: Vec<_> = self
            .options
            .iter()
            .filter_map(|option| Some((option, self.notes.get(option)?.trim())))
            .filter(|(_, note)| !note.is_empty())
            .collect();
        match noted.as_slice() {
            [] => None,
            [(_, note)] if self.options.len() == 1 => Some((*note).to_owned()),
            several => Some(several.iter().map(|(option, note)| format!("{option}: {note}")).collect::<Vec<_>>().join("\n")),
        }
    }

    pub(super) fn answer_freely(&mut self) {
        self.custom = true;
        self.options.clear();
    }

    pub(super) fn pick(&mut self, option: &str, multiple: bool) {
        self.custom = false;
        if !multiple {
            self.options = vec![option.to_owned()];
        } else if let Some(at) = self.options.iter().position(|selected| selected == option) {
            self.options.remove(at);
        } else {
            self.options.push(option.to_owned());
        }
    }
}

pub(super) fn collect_notes(questions: &[Question], answers: &[QuestionAnswer]) -> Option<Value> {
    let notes: Map<String, Value> = questions
        .iter()
        .zip(answers)
        .filter_map(|(question, answer)| Some((question.question.clone(), Value::String(answer.describe_notes()?))))
        .collect();
    (!notes.is_empty()).then(|| Value::Object(notes))
}

pub(super) fn render_answer_value(question: &Question, answer: &QuestionAnswer) -> Option<String> {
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

#[derive(Debug, PartialEq)]
pub enum Advance {
    Stay,
    Moved,
    Finished(Value),
}

#[derive(Clone)]
pub struct QuestionDraft {
    pub(super) questions: Vec<Question>,
    pub(super) answers: Vec<QuestionAnswer>,
    pub(super) step: usize,
}

impl QuestionDraft {
    fn new(questions: Vec<Question>) -> Self {
        let answers = questions.iter().map(|_| QuestionAnswer::default()).collect();
        Self { questions, answers, step: 0 }
    }

    pub fn step(&self) -> usize {
        self.step
    }

    fn current(&self) -> Option<&QuestionAnswer> {
        self.answers.get(self.step)
    }

    pub fn chosen(&self) -> &[String] {
        self.current().filter(|answer| !answer.custom).map_or(&[], |answer| answer.options.as_slice())
    }

    pub fn typed(&self) -> &str {
        self.current().filter(|answer| answer.custom).map_or("", |answer| answer.text.as_str())
    }

    pub fn pick(&mut self, option: &str) {
        let multiple = self.questions.get(self.step).is_some_and(|question| question.multiple);
        if let Some(answer) = self.answers.get_mut(self.step) {
            answer.pick(option, multiple);
        }
    }

    pub fn type_answer(&mut self, text: String) {
        if let Some(answer) = self.answers.get_mut(self.step) {
            answer.answer_freely();
            answer.text = text;
        }
    }

    pub fn advance(&mut self, skip: bool) -> Advance {
        let (Some(question), Some(answer)) = (self.questions.get(self.step), self.answers.get_mut(self.step)) else {
            return Advance::Stay;
        };
        if skip {
            *answer = QuestionAnswer::default();
        } else if !question.options.is_empty() && render_answer_value(question, answer).is_none() {
            return Advance::Stay;
        }
        if self.step + 1 == self.questions.len() {
            return Advance::Finished(self.partial_answer());
        }
        self.step += 1;
        Advance::Moved
    }

    fn partial_answer(&self) -> Value {
        let mut answers = Map::new();
        let mut typed = None;
        for (question, answer) in self.questions.iter().zip(&self.answers) {
            let Some(rendered) = render_answer_value(question, answer) else { continue };
            if answer.custom || question.options.is_empty() {
                typed = Some(rendered.clone());
            }
            answers.insert(question.question.clone(), Value::String(rendered));
        }
        let mut payload = json!({"allow": !answers.is_empty(), "answers": answers});
        if let Some(text) = typed.filter(|_| self.questions.len() == 1) {
            payload["text"] = Value::String(text);
        }
        if let Some(notes) = collect_notes(&self.questions, &self.answers) {
            payload["notes"] = notes;
        }
        payload
    }
}

pub fn saved<'a>(id: &str, cx: &'a App) -> Option<&'a QuestionDraft> {
    cx.try_global::<Drafts>().and_then(|drafts| drafts.0.get(id))
}

pub(crate) fn keep(id: String, draft: QuestionDraft, cx: &mut App) {
    cx.default_global::<Drafts>().0.insert(id, draft);
}

pub fn forget(id: &str, cx: &mut App) {
    if saved(id, cx).is_some() {
        cx.update_global::<Drafts, _>(|drafts, _| drafts.0.remove(id));
    }
}

pub fn edit<Outcome>(
    id: &str,
    questions: &Value,
    cx: &mut App,
    apply: impl FnOnce(&mut QuestionDraft) -> Outcome,
) -> Option<Outcome> {
    let questions = Vec::<Question>::deserialize(questions).ok()?;
    let drafts = &mut cx.default_global::<Drafts>().0;
    if drafts.get(id).is_none_or(|draft| draft.questions != questions) {
        drafts.insert(id.to_owned(), QuestionDraft::new(questions));
    }
    drafts.get_mut(id).map(apply)
}

#[cfg(test)]
mod tests {
    use super::{Advance, QuestionDraft};
    use crate::shell::dialogs::questions::Question;
    use serde_json::{Value, json};

    fn draft(questions: Value) -> QuestionDraft {
        QuestionDraft::new(serde_json::from_value::<Vec<Question>>(questions).unwrap())
    }

    #[test]
    fn skipping_leaves_only_that_question_out() {
        let mut draft = draft(json!([{"question":"Which?","options":["a","b"]},{"question":"Why?","options":["c"]}]));
        draft.pick("b");
        assert_eq!(draft.advance(false), Advance::Moved);
        assert_eq!(draft.advance(false), Advance::Stay);
        draft.pick("c");
        assert_eq!(
            draft.advance(true),
            Advance::Finished(json!({"allow":true,"answers":{"Which?":"b"}}))
        );
    }

    #[test]
    fn a_text_typed_for_one_of_several_questions_is_not_offered_to_the_others() {
        let mut draft = draft(json!([{"question":"Why?"},{"question":"How?"}]));
        draft.type_answer("because".into());
        assert_eq!(draft.advance(false), Advance::Moved);
        assert_eq!(draft.advance(true), Advance::Finished(json!({"allow":true,"answers":{"Why?":"because"}})));
    }

    #[test]
    fn typing_an_own_answer_drops_the_options_picked_before_it() {
        let mut draft = draft(json!([{"question":"Which?","options":["a","b"],"multiple":true}]));
        draft.pick("a");
        draft.type_answer("mine".into());
        draft.pick("b");
        assert_eq!(draft.chosen(), ["b"]);
    }

    #[test]
    fn skipping_every_question_declines_and_a_typed_answer_is_sent_as_text() {
        let mut skipped = draft(json!([{"question":"Which?","options":["a"]}]));
        assert_eq!(skipped.advance(true), Advance::Finished(json!({"allow":false,"answers":{}})));
        let mut typed = draft(json!([{"question":"Why?","options":["a"]}]));
        typed.pick("a");
        typed.type_answer(" because ".into());
        assert!(typed.chosen().is_empty());
        assert_eq!(
            typed.advance(false),
            Advance::Finished(json!({"allow":true,"answers":{"Why?":"because"},"text":"because"}))
        );
    }
}
