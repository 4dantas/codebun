mod chart;
mod json;
mod table;

use gpui_kit::*;

use crate::design::theme::Theme;

pub fn open_table(
    rows: Vec<Vec<String>>,
    locale: &str,
    window: &mut Window,
    cx: &mut App,
) -> AnyView {
    cx.new(|cx| table::TableView::new(rows, locale, window, cx))
        .into()
}

pub fn open_json(source: &str, locale: &str, window: &mut Window, cx: &mut App) -> Option<AnyView> {
    let root = serde_json::from_str(source).ok()?;
    Some(
        cx.new(|cx| json::JsonView::new(root, locale, window, cx))
            .into(),
    )
}

fn preview_surface(theme: &Theme) -> Div {
    div()
        .size_full()
        .min_w_0()
        .min_h_0()
        .flex()
        .flex_col()
        .overflow_hidden()
        .bg(theme.surface)
        .text_color(theme.fg)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
}

fn normalize_query(query: &str) -> String {
    query.trim().to_lowercase()
}

fn with_keyboard_scroll(
    element: Stateful<Div>,
    scroll: &UniformListScrollHandle,
    theme: &Theme,
) -> Stateful<Div> {
    let scroll = scroll.0.borrow().base_handle.clone();
    let step = theme.control.sm;
    element
        .tab_index(0)
        .focus_visible(|style| style.border_color(theme.accent))
        .border_1()
        .border_color(transparent_black())
        .on_key_down(move |event, window, cx| {
            let offset = scroll.offset();
            let page = scroll.bounds().size.height;
            let end = -scroll.max_offset().y;
            let top = match event.keystroke.key.as_str() {
                "up" => offset.y + step,
                "down" => offset.y - step,
                "pageup" => offset.y + page,
                "pagedown" => offset.y - page,
                "home" => px(0.),
                "end" => end,
                _ => return,
            };
            scroll.set_offset(point(offset.x, top.clamp(end, px(0.))));
            window.refresh();
            cx.stop_propagation();
        })
}

#[cfg(test)]
mod tests {
    use gpui_kit::{
        AnyView, App, AppContext as _, Bounds, Context, IntoElement, ParentElement as _, Render,
        Styled as _, Window, WindowBounds, WindowOptions, div, platform, px, size,
    };

    use crate::design::theme::Theme;

    use super::{open_json, open_table};

    struct PreviewHost {
        table: AnyView,
        tree: AnyView,
    }

    impl Render for PreviewHost {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .flex()
                .child(div().flex_1().min_w_0().h_full().child(self.table.clone()))
                .child(div().flex_1().min_w_0().h_full().child(self.tree.clone()))
        }
    }

    #[test]
    fn mounts_both_public_previews_in_narrow_panels_and_rejects_invalid_json() {
        const WINDOW_WIDTH: f32 = 520.;
        const WINDOW_HEIGHT: f32 = 360.;

        platform::headless()
            .with_assets(gpui_kit::assets::Assets)
            .run(|cx: &mut App| {
                gpui_kit::init(cx);
                Theme::default().install(cx);
                let bounds = Bounds::centered(None, size(px(WINDOW_WIDTH), px(WINDOW_HEIGHT)), cx);
                let (handle, _) = gpui_kit::open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(bounds)),
                        ..Default::default()
                    },
                    cx,
                    |window, cx| {
                        assert!(open_json("{invalid}", "pt", window, cx).is_none());
                        let tree = open_json(
                            r#"{"entries":[{"value":12}],"active":true}"#,
                            "pt",
                            window,
                            cx,
                        )
                        .unwrap();
                        let table = open_table(
                            vec![
                                vec!["Name".into(), "Amount".into(), "Description".into()],
                                vec!["First".into(), "-5".into(), "Long description".into()],
                                vec!["Second".into(), "7".into()],
                            ],
                            "en",
                            window,
                            cx,
                        );
                        cx.new(|_| PreviewHost { table, tree })
                    },
                )
                .unwrap();
                handle
                    .update(cx, |_, window, cx| window.draw(cx).clear(cx))
                    .unwrap();
                cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
            });
    }
}
