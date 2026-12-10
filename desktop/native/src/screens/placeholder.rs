
use gpui_kit::*;

use crate::design::theme::Theme;

pub struct Placeholder(SharedString);

impl Render for Placeholder {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        div().size_full().flex().items_center().justify_center().text_color(theme.muted).child(self.0.clone())
    }
}

pub fn view(id: &str, cx: &mut App) -> AnyView {
    let label: SharedString = id.to_owned().into();
    cx.new(|_| Placeholder(label)).into()
}
