use gpui_kit::*;

use crate::host::model::Model;

#[derive(Clone, Debug, PartialEq)]
pub struct DocumentRef {
    pub path: String,
    pub line: Option<u32>,
    pub reveal: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FileLink {
    pub path: String,
    pub line: Option<u32>,
}

pub(crate) enum ScreenRequest {
    OpenDocument(DocumentRef),
    FileMenu(FileLink),
    OpenWhiteboard,
    ManageSkills,
    ManageServers,
    ConfigureSpaceOrchestrator,
}

impl EventEmitter<ScreenRequest> for Model {}

impl ScreenRequest {
    pub(crate) fn emit(self, model: &Entity<Model>, cx: &mut App) {
        model.update(cx, |_, cx| cx.emit(self));
    }
}
