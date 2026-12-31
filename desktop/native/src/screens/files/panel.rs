use crate::design::WindowScope;
use super::*;

struct SharedFiles(WeakEntity<Files>);

impl Global for SharedFiles {}

pub(crate) fn shared_files(model: Entity<Model>, window: &mut Window, cx: &mut App) -> Entity<Files> {
    if let Some(files) = cx.try_global::<SharedFiles>().and_then(|shared| shared.0.upgrade())
        && files.read(cx).model == model
    {
        return files;
    }
    init(cx);
    let files = cx.new(|cx| Files::new(model, window, cx));
    cx.set_global(SharedFiles(files.downgrade()));
    files
}

impl Files {
    pub(crate) fn tab_for_path(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) -> Entity<FileTab> {
        if let Some(tab) = self.tabs.get(path) {
            return tab.clone();
        }
        let outside = !self.roots.iter().any(|root| is_inside(path, root));
        let tab = cx.new(|cx| FileTab::new(self.model.clone(), path.to_owned(), outside, WindowScope { window, cx }));
        self._subscriptions.push(cx.subscribe_in(&tab, window, Self::on_tab));
        if let Some(items) = self.diagnostics.get(path).cloned() {
            tab.update(cx, |tab, cx| tab.set_diagnostics(&items, cx));
        }
        self.tabs.insert(path.to_owned(), tab.clone());
        tab
    }

    pub(crate) fn panel_tab(&self, path: &str) -> Option<&Entity<FileTab>> {
        self.tabs.get(path)
    }

    pub(crate) fn release_panel_tab(&mut self, path: &str, cx: &App) {
        if self.panes.pane_of(path).is_none() && !self.dirty.contains(path)
            && let Some(tab) = self.tabs.remove(path)
        {
            tab.read(cx).lsp_close(cx);
        }
    }

    pub(super) fn pin_edited_tab(&mut self, path: &str, cx: &mut Context<Self>) {
        let panes = match self.panes.pane_of(path) {
            Some(_) => self.panes.pin(path),
            None => self.panes.open(&[path.to_owned()]),
        };
        self.set_panes(panes, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;
    use crate::host::bridge::Bridge;

    const DOCUMENT: &str = "/project/plan.md";

    fn workspace(cx: &mut App) -> Entity<Model> {
        let state = json!({"answers": {
            "fileRead": { "size": 6, "mtimeMs": 1, "binary": false, "truncated": false, "text": "# Plan" },
            "fileSave": 2
        }});
        let (bridge, _) = Bridge::replay(state, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| {
            model.store.snapshot = json!({"conversation":{"workspace":{"id":"markdown-panel","folders":[{"path":"/project"}]}}});
        });
        model
    }

    #[test]
    fn panel_edits_are_pinned_in_files_until_saved() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let model = workspace(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                shared_files(model.clone(), window, cx)
            }).unwrap();
            let tab = window.update(cx, |_, window, cx| files.update(cx, |files, cx| {
                assert!(files.panes.pane_of(DOCUMENT).is_none());
                files.tab_for_path(DOCUMENT, window, cx)
            })).unwrap();
            cx.spawn(async move |cx| {
                cx.update(|cx| window.update(cx, |_, window, cx| {
                    let editor = tab.read(cx).editor_state().unwrap();
                    editor.update(cx, |editor, cx| editor.replace_all("# Ação", window, cx));
                }).unwrap());
                let save = cx.update(|cx| window.update(cx, |_, window, cx| {
                    files.update(cx, |files, cx| files.release_panel_tab(DOCUMENT, cx));
                    let opened = shared_files(model, window, cx);
                    assert_eq!(files, opened);
                    assert_eq!(opened.read(cx).active(), Some(tab.clone()));
                    assert!(opened.read(cx).dirty.contains(DOCUMENT));
                    assert_eq!(tab.read(cx).text(cx).unwrap(), "# Ação");
                    tab.update(cx, |tab, cx| tab.save(None, window, cx))
                }).unwrap());
                let saved = save.await;
                cx.update(|cx| {
                    done.send(saved && !tab.read(cx).dirty && files.read(cx).dirty.is_empty()).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        assert!(finished.try_recv().unwrap());
    }
}
