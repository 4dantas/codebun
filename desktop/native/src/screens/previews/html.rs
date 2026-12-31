use std::sync::Arc;
use std::path::PathBuf;
use std::time::Duration;

use gpui_kit::component::text::TextView;
use gpui_kit::component::input::{EditorState, InputEvent};
use crate::conversation::chat::browser::{BrowserView, PreviewDocument, PreviewMode};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Status, bar};
use crate::design::i18n::pick;
use crate::design::inline_image::decode_inline_image;
use crate::host::model::Model;
use crate::design::theme::Theme;

const MAX_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;

const UNSAVED_PAGE_NAME: &str = "index.html";
const REFRESH_DELAY: Duration = Duration::from_millis(280);

pub struct HtmlPreview {
    path: PathBuf,
    model: Entity<Model>,
    html: Option<SharedString>,
    rendered_by: Option<EntityId>,
    has_load_error: bool,
    load_task: Option<Task<()>>,
    editor_events: Option<Subscription>,
}

impl HtmlPreview {
    fn pending(path: PathBuf, model: Entity<Model>) -> Self {
        Self {
            path, model, html: None, rendered_by: None,
            has_load_error: false, load_task: None, editor_events: None,
        }
    }

    pub fn new(path: PathBuf, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let mut preview = Self::pending(path.clone(), model);
        let file_read = cx.background_spawn(async move {
            if std::fs::metadata(&path).ok()?.len() > MAX_PREVIEW_BYTES {
                return None;
            }
            std::fs::read_to_string(&path).ok().map(SharedString::from)
        });
        preview.load_task = Some(cx.spawn(async move |this, cx| {
            let source = file_read.await;
            let _ = this.update(cx, |this, cx| this.show_source(source, cx));
        }));
        preview
    }

    pub(crate) fn from_source(source: SharedString, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let mut preview = Self::pending(PathBuf::from(UNSAVED_PAGE_NAME), model);
        preview.show_source(Some(source), cx);
        preview
    }

    pub(crate) fn from_editor(path: PathBuf, model: Entity<Model>, editor: &Entity<EditorState>, cx: &mut Context<Self>) -> Self {
        let mut preview = Self::pending(path, model);
        preview.show_source(Some(editor.read(cx).value()), cx);
        preview.editor_events = Some(cx.subscribe(editor, |this, editor, event: &InputEvent, cx| {
            if !matches!(event, InputEvent::Change) { return; }
            this.load_task = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(REFRESH_DELAY).await;
                let _ = this.update(cx, |this, cx| this.show_source(Some(editor.read(cx).value()), cx));
            }));
        }));
        preview
    }

    fn show_source(&mut self, source: Option<SharedString>, cx: &mut Context<Self>) {
        self.html = source.filter(|source| source.len() as u64 <= MAX_PREVIEW_BYTES);
        self.has_load_error = self.html.is_none();
        self.rendered_by = None;
        cx.notify();
    }

    fn load_browser(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<Entity<BrowserView>> {
        let html = self.html.clone()?;
        let browser = window.use_keyed_state(("html-browser", cx.entity_id()), cx, |window, cx| BrowserView::new(self.model.clone(), window, cx));
        if self.rendered_by != Some(browser.entity_id()) {
            self.rendered_by = Some(browser.entity_id());
            let document = PreviewDocument::new(&self.path, html, &self.model.read(cx).store.snapshot, PreviewMode::Interactive);
            browser.update(cx, |browser, cx| browser.preview_html(document, window, cx));
        }
        browser.read(cx).has_page().then_some(browser)
    }

    fn basic_preview(&self) -> Div {
        let page = self.html.clone().map(|html| {
            TextView::html("html-preview", html)
                .selectable(true)
                .link(|_, _| None)
                .image_source(|uri| match decode_inline_image(uri.as_ref()) {
                    Some(image) => ImageSource::Image(Arc::new(image)),
                    None => ImageSource::Custom(Arc::new(|_, _| None)),
                })
        });
        div().flex_1().min_h_0().child(
            div().id("html-scroll").size_full().overflow_y_scroll()
                .bg(gpui_kit::white()).text_color(gpui_kit::black()).p(px(16.)).children(page),
        )
    }
}

impl Render for HtmlPreview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let browser = self.load_browser(window, cx);
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale();
        div().size_full().flex().flex_col()
            .when(self.has_load_error, |this| {
                this.child(Status::alert(
                    pick(locale, "Não foi possível montar a prévia. Volte ao código para revisar o HTML.", "Could not build the preview. Return to the code to review the HTML."),
                    &theme,
                ))
            })
            .map(|page| match browser {
                Some(browser) => page.child(div().flex_1().min_h_0().child(browser)),
                None if self.html.is_some() => page.child(bar(&theme).child(pick(locale,
                    "Instale Chrome ou Chromium para exibir CSS e executar JavaScript.",
                    "Install Chrome or Chromium to display CSS and run JavaScript.",
                ))).child(self.basic_preview()),
                None => page,
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;
    use crate::host::bridge::Bridge;
    use serde_json::{Value, json};
    use std::time::Instant;

    const CLICKED: [u8; 4] = [0, 255, 255, 255];
    const READY: [u8; 4] = [0, 0, 255, 255];
    const MOVING: [u8; 4] = [0, 255, 0, 255];
    const RELEASED: [u8; 4] = [255, 0, 0, 255];

    fn animation_files() -> tempfile::TempDir {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("layout base.css"), "@import 'theme.css';").unwrap();
        std::fs::write(folder.path().join("theme.css"), ":root { --color: #123456 }").unwrap();
        std::fs::write(folder.path().join("index.html"), r#"
            <link rel="stylesheet" href="layout%20base.css?v=1">
            <style>body { background: var(--color) }</style>
            <body><script>window.paint = color => document.body.style.background = color; paint('black')</script>
            <script type="module" src="animation.mjs"></script></body>"#).unwrap();
        std::fs::write(folder.path().join("animation.mjs"), r#"
            import { direction } from './keys.js';
            let held = false;
            addEventListener('keydown', event => {
                if (event.key === direction && event.code === direction) held = true;
            });
            addEventListener('keyup', event => {
                if (event.key !== direction) return;
                held = false;
                paint('blue');
            });
            function animate() {
                if (held) paint('lime');
                requestAnimationFrame(animate);
            }
            animate();
            addEventListener('click', () => paint('yellow'));
            if (getComputedStyle(document.body).getPropertyValue('--color').trim() === '#123456') paint('red');
        "#).unwrap();
        std::fs::write(folder.path().join("keys.js"), "export const direction = 'ArrowRight';").unwrap();
        folder
    }

    fn click_page(_: &Entity<BrowserView>, window: &mut Window, cx: &mut App) {
        let position = point(px(48.), px(16.));
        let button = MouseButton::Left;
        window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { position, button, click_count: 1, ..Default::default() }), cx);
        window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { position, button, click_count: 1, ..Default::default() }), cx);
    }

    type AnimationStep = ([u8; 4], fn(&Entity<BrowserView>, &mut Window, &mut App));
    const ANIMATION_STEPS: &[AnimationStep] = &[
        (READY, click_page),
        (CLICKED, press_arrow),
        (MOVING, |_, window, cx| {
            let keystroke = Keystroke::parse("right").unwrap();
            window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), cx);
        }),
        (RELEASED, press_arrow),
        (MOVING, |browser, _, cx| browser.update(cx, |browser, _| browser.release_preview_keys())),
        (RELEASED, |_, _, _| {}),
    ];

    fn press_arrow(_: &Entity<BrowserView>, window: &mut Window, cx: &mut App) {
        window.dispatch_keystroke(Keystroke::parse("right").unwrap(), cx);
    }

    fn shows_frame(browser: &Entity<BrowserView>, expected: &[u8; 4], cx: &App) -> bool {
        let view = browser.read(cx);
        !view.is_loading
            && view.frame.as_ref().and_then(|frame| frame.as_bytes(0)).is_some_and(|pixels| pixels.starts_with(expected))
    }

    struct AnimationProbe {
        browsers: std::sync::mpsc::Receiver<Entity<BrowserView>>,
        browser: Option<Entity<BrowserView>>,
    }

    impl AnimationProbe {
        fn advance(&mut self, (expected, next_action): AnimationStep, window: &mut Window, cx: &mut App) -> Option<[u8; 4]> {
            if let Ok(created) = self.browsers.try_recv() {
                self.browser = Some(created);
            }
            let browser = self.browser.as_ref()?;
            if !shows_frame(browser, &expected, cx) {
                return None;
            }
            next_action(browser, window, cx);
            Some(expected)
        }
    }

    async fn exercise_animation(window: AnyWindowHandle, browsers: std::sync::mpsc::Receiver<Entity<BrowserView>>, cx: &mut AsyncApp) -> Vec<[u8; 4]> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut probe = AnimationProbe { browsers, browser: None };
        let mut colors = Vec::new();
        for &step in ANIMATION_STEPS {
            loop {
                if Instant::now() >= deadline { return colors; }
                cx.background_executor().timer(Duration::from_millis(20)).await;
                let rendered = cx.update(|cx| window.update(cx, |_, window, cx| {
                    window.draw(cx).clear(cx);
                    probe.advance(step, window, cx)
                }).unwrap());
                if let Some(color) = rendered {
                    colors.push(color);
                    break;
                }
            }
        }
        colors
    }

    #[test]
    #[ignore = "requires a local Chrome or Chromium installation"]
    fn runs_scripts_on_open_and_handles_clicks_and_held_keys() {
        let folder = animation_files();
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| {
                model.store.snapshot = json!({"conversation":{"workspace":{"folders":[{"path":folder.path()}]}}});
            });
            let (created, browsers) = std::sync::mpsc::channel();
            cx.observe_new::<BrowserView>(move |_, _, cx| created.send(cx.entity()).unwrap()).detach();
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| {
                cx.new(|cx| HtmlPreview::new(folder.path().join("index.html"), model, cx))
            }).unwrap();
            cx.spawn(async move |cx| {
                done.send(exercise_animation(window, browsers, cx).await).unwrap();
                drop(folder);
                cx.update(|cx| cx.quit());
            }).detach();
        });
        let expected = ANIMATION_STEPS.iter().map(|(color, _)| *color).collect::<Vec<_>>();
        assert_eq!(finished.try_recv().unwrap(), expected);
    }
}
