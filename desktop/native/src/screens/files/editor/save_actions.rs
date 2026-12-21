use super::*;
use crate::design::i18n::pick;
use crate::screens::files::lsp;
use gpui_kit::component::{WindowExt as _, input::Rope, notification::Notification};

const FIX_ALL: &str = "source.fixAll";
const ORGANIZE_IMPORTS: &str = "source.organizeImports";

fn select_source_action<'actions>(actions: &'actions Value, kind: &str) -> Option<&'actions Value> {
    actions.as_array()?.iter().filter(|action| {
        action.get("disabled").is_none() && action["kind"].as_str().is_some_and(|candidate| {
            candidate == kind || candidate.strip_prefix(kind).is_some_and(|suffix| suffix.starts_with('.'))
        })
    }).max_by_key(|action| (action["isPreferred"] == true, action["kind"] == kind))
}

impl FileTab {
    pub(super) fn save_with_actions(&mut self, options: options::Options, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        self.saving = true;
        let generation = self.load_generation;
        let actions = [(options.fix_all, FIX_ALL), (options.organize_imports, ORGANIZE_IMPORTS)];
        cx.spawn_in(window, async move |tab, cx| {
            for (enabled, kind) in actions {
                if !enabled { continue }
                let Ok(request) = tab.update_in(cx, |tab, window, cx| tab.run_save_action(kind, window, cx)) else { return false };
                request.await;
            }
            if options.format {
                let Ok(format) = tab.update_in(cx, |tab, window, cx| tab.format(window, cx)) else { return false };
                let _ = format.await;
            }
            let Ok(write) = tab.update_in(cx, |tab, window, cx| {
                tab.saving = false;
                if tab.load_generation != generation || !tab.takes_edits() {
                    cx.notify();
                    return Task::ready(false);
                }
                tab.write(overwrite, window, cx)
            }) else { return false };
            write.await
        })
    }

    fn run_save_action(&self, kind: &'static str, window: &mut Window, cx: &mut Context<Self>) -> Task<()> {
        let (Some(client), Some(text)) = (self.lsp.clone(), self.text(cx)) else { return Task::ready(()) };
        let (line, character) = lsp::lsp_position(&Rope::from(text.as_str()), text.len());
        let range = json!({"start":{"line":0,"character":0},"end":{"line":line,"character":character}});
        client.sync(&text, cx);
        let actions = client.request("codeAction", json!({"path":self.path,"range":range,"only":kind}), cx);
        let snapshot = (self.load_generation, self.revision);
        cx.spawn_in(window, async move |tab, cx| {
            let actions = match actions.await {
                Ok(actions) => actions,
                Err(error) => {
                    let _ = cx.update(|window, cx| window.push_notification(Notification::error(error), cx));
                    return;
                }
            };
            let Some(action) = select_source_action(&actions, kind) else { return };
            let Ok(Some(reply)) = tab.read_with(cx, |tab, cx| {
                ((tab.load_generation, tab.revision) == snapshot && tab.takes_edits()).then(|| {
                    client.request("codeActionApply", json!({"path":tab.path,"action":action}), cx)
                })
            }) else { return };
            let edits = reply.await;
            tab.update_in(cx, |tab, window, cx| {
                if (tab.load_generation, tab.revision) == snapshot && tab.takes_edits() {
                    tab.accept_save_edits(&text, edits, window, cx);
                }
            }).ok();
        })
    }

    fn accept_save_edits(&self, text: &str, edits: Result<Value, String>, window: &mut Window, cx: &mut Context<Self>) {
        let edits = match edits {
            Ok(edits) => edits,
            Err(error) => return window.push_notification(Notification::error(error), cx),
        };
        let Some(files) = edits.as_object().filter(|files| !files.is_empty()) else { return };
        let updated = (files.len() == 1).then(|| files.get(&self.path)).flatten()
            .and_then(Value::as_array).and_then(|changes| lsp::checked_text(text, changes));
        let Some(updated) = updated else {
            let note = pick(self.ui_locale(cx), "A correção exige revisão manual. O arquivo será salvo sem ela.", "This fix needs review. Saving without it.");
            return window.push_notification(Notification::info(note), cx);
        };
        if let Some(editor) = self.editor.as_ref().filter(|_| updated != text) {
            replace_keeping_view(editor, updated, window, cx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::select_source_action;
    use serde_json::json;

    #[test]
    fn save_ignores_unrelated_and_disabled_actions() {
        let actions = json!([{"kind":"quickfix"}, {"kind":"source.fixAllBad"}, {"kind":"source.fixAll","disabled":{}},
            {"kind":"source.fixAll.ts","isPreferred":true}]);
        assert_eq!(select_source_action(&actions, "source.fixAll"), Some(&actions[3]));
        assert!(select_source_action(&actions, "source.organizeImports").is_none());
    }
}
