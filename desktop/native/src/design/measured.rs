use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::*;

pub struct Measured {
    measured_panel: Entity<MeasuredPanel>,
    size: Rc<Cell<Option<Size<Pixels>>>>,
}

struct MeasuredPanel {
    content: AnyView,
    size: Rc<Cell<Option<Size<Pixels>>>>,
}

impl Render for MeasuredPanel {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let size = self.size.clone();
        div()
            .w_full()
            .on_children_prepainted(move |bounds, window, _| {
                let Some(bounds) = bounds.first() else { return };
                if size.replace(Some(bounds.size)).is_some_and(|previous_size| previous_size != bounds.size) {
                    window.request_animation_frame();
                }
            })
            .child(self.content.clone())
    }
}

impl Measured {
    pub fn new(content: impl Into<AnyView>, app: &mut App) -> Self {
        let size = Rc::new(Cell::new(None));
        let content = content.into();
        let measured_panel = app.new(|_| MeasuredPanel { content, size: size.clone() });
        Self { measured_panel, size }
    }

    pub fn reset(&self) {
        self.size.set(None);
    }

    pub fn element(&self) -> AnyElement {
        match self.size.get() {
            Some(size) => self
                .measured_panel
                .clone()
                .cached(StyleRefinement::default().w_full().h(size.height))
                .into_any_element(),
            None => self.measured_panel.clone().into_any_element(),
        }
    }
}
