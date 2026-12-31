use super::{Files, editor::replace_keeping_view, lsp, storage::TextFormat, ui};
use crate::design::{i18n::pick, kit, theme::Theme};
use crate::host::model::Model;
use gpui_kit::component::{WindowExt as _, input::Rope, notification::Notification};
use gpui_kit::*;
use serde_json::{Value, json};

pub(super) struct FileChange {
    pub path: String,
    pub edits: Vec<Value>,
    pub selected: Vec<bool>,
    original: String,
    disk_mtime: Option<f64>,
    format: Option<TextFormat>,
    pub previews: Vec<String>,
}

impl FileChange {
    pub fn from_edits(path: String, edits: Vec<Value>, original: String, disk_mtime: Option<f64>) -> Result<Self, String> {
        let rope = Rope::from(original.as_str());
        let mut previews = Vec::new();
        for edit in &edits {
            let range = lsp::checked_range(&rope, &edit["range"]).ok_or_else(|| path.clone())?;
            let before = &original[range];
            let after = edit["newText"].as_str().ok_or_else(|| path.clone())?;
            let line = edit["range"]["start"]["line"].as_u64().unwrap_or_default() + 1;
            previews.push(format!("{line}   {} → {}", excerpt(before), excerpt(after)));
        }
        Ok(Self { path, selected: vec![true; edits.len()], edits, original, disk_mtime, format: None, previews })
    }

    pub fn with_disk_format(mut self, format: Option<TextFormat>) -> Self {
        self.format = format;
        self
    }

    pub fn selected_count(&self) -> usize {
        self.selected.iter().filter(|selected| **selected).count()
    }

    pub fn toggle(&mut self, edit: Option<usize>) {
        if let Some(index) = edit {
            self.selected[index] = !self.selected[index];
        } else {
            let select_all = self.selected_count() != self.edits.len();
            self.selected.fill(select_all);
        }
    }

    fn replacement(self) -> Result<Replacement, String> {
        let edits = self.edits.into_iter().zip(self.selected).filter_map(|(edit, selected)| selected.then_some(edit)).collect::<Vec<_>>();
        let after = lsp::checked_text(&self.original, &edits).ok_or_else(|| self.path.clone())?;
        Ok(Replacement { path: self.path, before: self.original, after, disk_mtime: self.disk_mtime, format: self.format })
    }
}

fn excerpt(text: &str) -> String {
    if text.is_empty() { return "∅".to_owned() }
    text.replace('\n', " ↵ ").replace('\t', "⇥")
}

#[derive(Clone)]
struct Replacement {
    path: String,
    before: String,
    after: String,
    disk_mtime: Option<f64>,
    format: Option<TextFormat>,
}

impl Replacement {
    fn reverse(mut self) -> Self {
        std::mem::swap(&mut self.before, &mut self.after);
        self
    }

    async fn write(&mut self, model: &Entity<Model>, cx: &mut AsyncWindowContext) -> Result<(), String> {
        let input = json!({"path":self.path,"text":self.after,"expectedText":self.before,"expectedMtimeMs":self.disk_mtime,"format":self.format});
        let write = cx.update(|_, cx| model.read(cx).call("fileSave", input, cx)).map_err(|error| error.to_string())?;
        self.disk_mtime = Some(write.await?.as_f64().ok_or_else(|| self.path.clone())?);
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Refactoring {
    pub is_busy: bool,
    undo: Vec<Replacement>,
}

impl Files {
    pub(super) fn apply_changes(&mut self, changes: Vec<FileChange>, window: &mut Window, cx: &mut Context<Self>) {
        let changes = changes.into_iter().filter(|change| change.selected_count() > 0).map(FileChange::replacement).collect::<Result<Vec<_>, _>>();
        match changes {
            Ok(batch) => self.commit_batch(batch, false, window, cx),
            Err(path) => {
                let note = pick(self.ui_locale(cx), "Alterações incompatíveis", "Conflicting edits");
                window.push_notification(Notification::error(format!("{note} · {path}")), cx);
            }
        }
    }

    fn validate_batch(&self, batch: &[Replacement], workspace: &str, cx: &App) -> Result<(), String> {
        let stale = batch.iter().any(|change| match self.tabs.get(&change.path) {
            None => change.disk_mtime.is_none() || self.storage.read_draft(&change.path).is_some(),
            Some(tab) => {
                let tab = tab.read(cx);
                change.disk_mtime.is_some() || !tab.takes_edits() || tab.text(cx).as_ref() != Some(&change.before)
            }
        });
        if self.workspace != workspace || stale {
            return Err(pick(self.ui_locale(cx), "Um arquivo ou o projeto mudou. Revise novamente.", "A file or the project changed. Review again.").to_owned());
        }
        Ok(())
    }

    fn commit_batch(&mut self, mut batch: Vec<Replacement>, undoing: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.refactoring.is_busy || batch.is_empty() { return }
        let workspace = self.workspace.clone();
        if let Err(error) = self.validate_batch(&batch, &workspace, cx) {
            return window.push_notification(Notification::error(error), cx);
        }
        self.refactoring.is_busy = true;
        let model = self.model.clone();
        cx.spawn_in(window, async move |files, cx| {
            let mut written = Vec::new();
            let outcome = write_batch(&files, &workspace, BatchProgress { batch: &mut batch, written: &mut written }, cx).await;
            if let Err(mut error) = outcome {
                error.push_str(&Self::rollback_edits(&batch, written, &model, cx).await);
                files.update_in(cx, |_, window, cx| window.push_notification(Notification::error(error), cx)).ok();
            } else {
                files.update(cx, |files, _| {
                    if !undoing {
                        files.refactoring.undo = batch.into_iter().map(Replacement::reverse).collect();
                    } else {
                        files.refactoring.undo.clear();
                    }
                }).ok();
            }
            files.update_in(cx, |files, window, cx| {
                if workspace != files.workspace { return }
                files.refactoring.is_busy = false;
                files.refresh_from_disk(window, cx);
                cx.notify();
            }).ok();
        }).detach();
        self.focus_active(window, cx);
        cx.notify();
    }

    async fn rollback_edits(
        batch: &[Replacement],
        written: Vec<usize>,
        model: &Entity<Model>,
        cx: &mut AsyncWindowContext,
    ) -> String {
        let mut error = String::new();
        for index in written.into_iter().rev() {
            let mut rollback = batch[index].clone().reverse();
            if let Err(failure) = rollback.write(model, cx).await {
                error.push_str(&format!(" · {} ({failure})", rollback.path));
            }
        }
        error
    }

    pub(super) fn undo_refactoring(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.commit_batch(self.refactoring.undo.clone(), true, window, cx);
    }

    pub(super) fn refactoring_bar(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let history = &self.refactoring.undo;
        if history.is_empty() || self.refactoring.is_busy { return None }
        let locale = self.ui_locale(cx);
        let label = pick(locale, "Alterações aplicadas", "Edits applied");
        let undo = kit::icon_button("undo-refactor", "Undo2", pick(locale, "Desfazer alterações", "Undo edits"), theme)
            .on_click(cx.listener(|files, _, window, cx| files.undo_refactoring(window, cx)));
        let dismiss = kit::icon_button("dismiss-refactor", "X", pick(locale, "Fechar", "Dismiss"), theme)
            .on_click(cx.listener(|files, _, _, cx| { files.refactoring.undo.clear(); cx.notify(); }));
        Some(ui::bar(false, label, vec![undo.into_any_element(), dismiss.into_any_element()], theme))
    }
}

struct BatchProgress<'a> {
    batch: &'a mut [Replacement],
    written: &'a mut Vec<usize>,
}

async fn write_batch(
    files: &WeakEntity<Files>,
    workspace: &str,
    BatchProgress { batch, written }: BatchProgress<'_>,
    cx: &mut AsyncWindowContext,
) -> Result<(), String> {
    for (index, change) in batch.iter_mut().enumerate() {
        if change.disk_mtime.is_none() { continue }
        let model = files.read_with(cx, |files, cx| {
            files.validate_batch(std::slice::from_ref(change), workspace, cx)?;
            Ok::<_, String>(files.model.clone())
        }).map_err(|error| error.to_string())??;
        change.write(&model, cx).await?;
        written.push(index);
    }
    files.update_in(cx, |files, window, cx| {
        files.validate_batch(batch, workspace, cx)?;
        for change in batch.iter().filter(|change| change.disk_mtime.is_none()) {
            if let Some(editor) = files.tabs[&change.path].read(cx).editor_state() {
                replace_keeping_view(&editor, change.after.clone(), window, cx);
            }
        }
        Ok(())
    }).map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{FileChange, TextFormat};
    use crate::screens::files::storage::TextEncoding;
    use serde_json::{Value, json};

    fn rename(start: u32, end: u32) -> Value {
        json!({"range":{"start":{"line":0,"character":start},"end":{"line":0,"character":end}},"newText":"sum"})
    }

    #[test]
    fn review_can_select_one_occurrence_and_reverse_it() {
        let format = TextFormat { encoding: TextEncoding::Latin1, bom: true };
        let mut change = FileChange::from_edits("a.ts".into(), vec![rename(0, 3), rename(6, 9)], "tot + tot".into(), None).unwrap().with_disk_format(Some(format));
        assert_eq!(change.previews[0], "1   tot → sum");
        change.toggle(None);
        assert_eq!(change.selected_count(), 0);
        change.toggle(Some(1));
        let replacement = change.replacement().unwrap();
        assert_eq!(replacement.after, "tot + sum");
        let undo = replacement.reverse();
        assert_eq!(undo.before, "tot + sum");
        assert_eq!(undo.after, "tot + tot");
        assert_eq!(undo.format, Some(format));
    }

    #[test]
    fn overlapping_edits_and_stale_ranges_are_rejected() {
        let change = FileChange::from_edits("a.ts".into(), vec![rename(0, 3), rename(1, 2)], "tot".into(), None).unwrap();
        assert!(change.replacement().is_err());
        assert!(FileChange::from_edits("a.ts".into(), vec![rename(0, 4)], "tot".into(), None).is_err());
    }
}
