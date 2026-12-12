use gpui_kit::component::input::Textarea;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Board, Drag, LoadState, StillLayer, Target, Tool, Typing};
use crate::design::i18n::pick;
use crate::design::raster::{Pixels as RasterPixels, render, tree};
use crate::screens::previews::{button, measure};
use crate::screens::whiteboard::geometry::{self, Frame, Handle, ScenePoint, SELECTION_PADDING};
use crate::screens::whiteboard::scene::{Area, paint};
use crate::design::theme::Theme;
use serde_json::Value;

pub(super) fn indexes_changed_by_drag(original: &[Value], current: &[Value]) -> Vec<usize> {
    (0..current.len()).filter(|&index| original.get(index) != Some(&current[index])).collect()
}

impl Board {
    pub(super) fn to_scene(&self, point: Point<Pixels>) -> (f64, f64) {
        let x = f64::from(f32::from(point.x - self.bounds.origin.x));
        let y = f64::from(f32::from(point.y - self.bounds.origin.y));
        (self.origin.0 + x / self.zoom, self.origin.1 + y / self.zoom)
    }

    pub(super) fn to_screen(&self, x: f64, y: f64) -> (f32, f32) {
        (((x - self.origin.0) * self.zoom) as f32, ((y - self.origin.1) * self.zoom) as f32)
    }

    pub(super) fn zoom_at(&mut self, factor: f64, anchor: (f64, f64), cx: &mut Context<Self>) {
        let zoom = (self.zoom * factor).clamp(0.1, 30.);
        self.origin = (anchor.0 - (anchor.0 - self.origin.0) * self.zoom / zoom, anchor.1 - (anchor.1 - self.origin.1) * self.zoom / zoom);
        self.zoom = zoom;
        self.draw(cx);
        cx.notify();
    }

    fn viewport_size(&self) -> (f64, f64) {
        (f64::from(f32::from(self.bounds.size.width)), f64::from(f32::from(self.bounds.size.height)))
    }

    pub(super) fn center(&self) -> (f64, f64) {
        let (width, height) = self.viewport_size();
        (self.origin.0 + width / 2. / self.zoom, self.origin.1 + height / 2. / self.zoom)
    }

    fn in_sight(&self) -> bool {
        let (width, height) = self.viewport_size();
        self.scene.extent().is_some_and(|extent| {
            extent.x >= self.origin.0 && extent.y >= self.origin.1 && extent.x + extent.width <= self.origin.0 + width / self.zoom && extent.y + extent.height <= self.origin.1 + height / self.zoom
        })
    }

    pub(super) fn fit_to_drawing(&mut self) {
        let (width, height) = self.viewport_size();
        let Some(extent) = self.scene.extent() else {
            self.origin = (0., 0.);
            return;
        };
        let horizontal_gutter = (width * 0.08).min(48.);
        let vertical_gutter = (height * 0.22).min(60.);
        self.zoom = ((width - 2. * horizontal_gutter) / extent.width.max(1.))
            .min((height - 2. * vertical_gutter) / extent.height.max(1.)).clamp(0.1, 1.);
        self.origin = (extent.x + extent.width / 2. - width / 2. / self.zoom, extent.y + extent.height / 2. - height / 2. / self.zoom);
    }

    fn resized(&mut self, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        if bounds != self.bounds {
            let whole = self.fitted && self.in_sight();
            if self.fitted {
                self.origin.0 += f64::from(f32::from(self.bounds.size.width - bounds.size.width)) / 2. / self.zoom;
                self.origin.1 += f64::from(f32::from(self.bounds.size.height - bounds.size.height)) / 2. / self.zoom;
            }
            self.bounds = bounds;
            if !self.fitted && bounds.size.width > px(1.) {
                self.fitted = true;
                self.fit_to_drawing();
            } else if whole && !self.in_sight() {
                self.fit_to_drawing();
            }
            self.draw(cx);
        }
    }

    pub(super) fn draw(&mut self, cx: &mut Context<Self>) {
        let (width, height) = (f32::from(self.bounds.size.width), f32::from(self.bounds.size.height));
        if width < 1. || height < 1. {
            return;
        }
        if self.rendering {
            self.again = true;
            return;
        }
        let theme = Theme::global(cx);
        let (background_svg, moving_svg, still_layer) = self.drawing_layers(width, height, theme);
        let scale = self.dpr;
        self.rendering = true;
        let job = cx.background_spawn(async move {
            let rasterize = |svg: Option<String>| svg.map(|svg| render(&tree(&svg)?, scale, [0, 0, 0, 0]).map(|(pixels, _)| pixels)).transpose();
            Ok::<_, String>((rasterize(background_svg)?, rasterize(moving_svg)?))
        });
        self._render = Some(cx.spawn(async move |this, cx| {
            let result = job.await;
            let _ = this.update(cx, |this, cx| this.finish_drawing_layers(result, still_layer, cx));
        }));
    }

    fn drawing_layers(&self, width: f32, height: f32, theme: &Theme) -> (Option<String>, Option<String>, Option<StillLayer>) {
        let dark = theme.mode.is_dark();
        let background = match self.scene.background() {
            Some(color) => paint(color, dark),
            None => "none".into(),
        };
        let view = Area { x: self.origin.0, y: self.origin.1, width: f64::from(width) / self.zoom, height: f64::from(height) / self.zoom };
        let edited_text_index = match &self.typing {
            Some(Typing { target: Target::Existing(id), .. }) => self.scene.index_of(id),
            _ => None,
        };
        let svg = |background: &str, keep: &dyn Fn(usize) -> bool| {
            self.scene.to_svg_where(view, f64::from(width), f64::from(height), dark, background, |index| Some(index) != edited_text_index && self.playback.as_ref().is_none_or(|playback| index < playback.element_index) && keep(index))
        };
        let moving_indexes = self.history.last().filter(|_| self.live).map(|before| indexes_changed_by_drag(before, &self.scene.elements)).filter(|moving_indexes| !moving_indexes.is_empty());
        match moving_indexes {
            Some(moving_indexes) => {
                let key = StillLayer { moving: moving_indexes, view, scale: self.dpr, background: background.clone() };
                let base = (self.still.as_ref() != Some(&key)).then(|| svg(&background, &|index| !key.moving.contains(&index)));
                (base, Some(svg("none", &|index| key.moving.contains(&index))), Some(key))
            }
            None => (Some(svg(&background, &|_| true)), None, None),
        }
    }

    fn finish_drawing_layers(
        &mut self, result: Result<(Option<RasterPixels>, Option<RasterPixels>), String>,
        still_layer: Option<StillLayer>, cx: &mut Context<Self>,
    ) {
        self.rendering = false;
        if let Ok((background_pixels, moving_pixels)) = result {
            if let Some(background_pixels) = background_pixels
                && let Some(previous_image) = self.image.replace(background_pixels.image())
            {
                cx.drop_image(previous_image, None);
            }
            if let Some(previous_image) = std::mem::replace(&mut self.top, moving_pixels.map(|pixels| pixels.image())) {
                cx.drop_image(previous_image, None);
            }
            self.still = still_layer;
            cx.notify();
        }
        if std::mem::take(&mut self.again) {
            self.draw(cx);
        }
    }

    fn interactive_canvas(&self, theme: &Theme, cursor: CursorStyle, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("whiteboard")
            .key_context("Whiteboard")
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(theme.app)
            .cursor(cursor)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| this.key(event, window, cx)))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, window, cx| this.down(event, window, cx)))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| this.moved(event, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, cx| this.up(cx)))
            .on_mouse_up_out(MouseButton::Left, cx.listener(|this, _: &MouseUpEvent, _, cx| this.up(cx)))
            .on_scroll(cx.listener(|this, event: &ScrollEvent, _, cx| this.wheel(event, cx)))
    }

    fn load_message(&self, locale: &str, theme: &Theme) -> Option<Div> {
        match &self.load {
            LoadState::Ready => None,
            LoadState::Loading => Some(div().text_size(theme.text_sm.size).text_color(theme.muted).child(pick(locale, "Carregando…", "Loading…"))),
            LoadState::Failed(error) => Some(
                div()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(8.))
                    .p(px(24.))
                    .child(crate::design::art::spot(crate::design::art::Art::Error, true, theme))
                    .child(div().text_size(theme.text_md.size).text_color(theme.fg).child(pick(locale, "Não foi possível abrir o desenho", "Could not open drawing")))
                    .child(div().max_w(px(480.)).text_center().text_size(theme.text_sm.size).text_color(theme.muted).child(format!(
                        "{} ({error})",
                        pick(locale, "Este arquivo não contém uma cena Excalidraw válida.", "This file does not contain a valid Excalidraw scene."),
                    ))),
            ),
        }
    }

    fn conflict_banner(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        self.conflict.map(|disk| {
            div()
                .absolute()
                .bottom(px(12.))
                .w_full()
                .flex()
                .justify_center()
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(8.))
                        .p(px(10.))
                        .rounded(theme.radius)
                        .border_1()
                        .border_color(theme.warning)
                        .bg(theme.surface)
                        .occlude()
                        .text_size(theme.text_sm.size)
                        .text_color(theme.fg)
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(pick(locale, "O arquivo mudou no disco. Nada foi gravado.", "The file changed on disk. Nothing was written."))
                        .child(button("wb-reload", pick(locale, "Recarregar do disco", "Reload from disk"), theme).on_click(cx.listener(|this, _, _, cx| this.reload(cx))))
                        .child(
                            button("wb-overwrite", pick(locale, "Sobrescrever", "Overwrite"), theme)
                                .on_click(cx.listener(move |this, _, _, cx| this.write(Some(disk), cx).detach())),
                        ),
                )
        })
    }

    fn marquee_box(&self, theme: &Theme) -> Option<Div> {
        match &self.drag {
            Some(Drag::Marquee { from, to, .. }) => {
                let area = geometry::bounding_area(&[*from, *to]);
                let (x, y) = self.to_screen(area.x, area.y);
                Some(
                    div()
                        .absolute()
                        .left(px(x))
                        .top(px(y))
                        .w(px((area.width * self.zoom) as f32))
                        .h(px((area.height * self.zoom) as f32))
                        .border_1()
                        .border_color(theme.info)
                        .bg(theme.info.opacity(0.08)),
                )
            }
            _ => None,
        }
    }

    fn text_field(&self) -> Option<Div> {
        self.typing.as_ref().map(|typing| {
            let (x, y) = self.to_screen(typing.at.0, typing.at.1);
            let size = (typing.size * self.zoom).clamp(10., 80.) as f32;
            div()
                .absolute()
                .left(px(x - 9.))
                .top(px(y - 5.))
                .w(px((size * 14.).max(220.)))
                .text_size(px(size))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(Textarea::new(&typing.field))
        })
    }

    fn overlay(&self, frame: Option<Frame>, handles: Vec<(Handle, ScenePoint)>, ink: Hsla, face: Hsla) -> impl IntoElement + use<> {
        let screen = |point: ScenePoint| {
            let (x, y) = self.to_screen(point.0, point.1);
            (x, y)
        };
        let outline: Vec<(f32, f32)> = frame
            .map(|frame| {
                let padding = SELECTION_PADDING / self.zoom;
                let (area, center) = (frame.area, geometry::middle(frame.area));
                [(area.x - padding, area.y - padding), (area.x + area.width + padding, area.y - padding), (area.x + area.width + padding, area.y + area.height + padding), (area.x - padding, area.y + area.height + padding)]
                    .map(|corner| screen(geometry::rotate(corner, center, frame.angle)))
                    .to_vec()
            })
            .unwrap_or_default();
        let dots: Vec<(bool, (f32, f32))> =
            handles.into_iter().map(|(handle, point)| (matches!(handle, Handle::Rotate | Handle::Start | Handle::End), screen(point))).collect();
        canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let place_in_canvas = |position: (f32, f32)| bounds.origin + point(px(position.0), px(position.1));
                if let Some(&first) = outline.first() {
                    let mut path = PathBuilder::stroke(px(1.));
                    path.move_to(place_in_canvas(first));
                    for &corner in outline.iter().skip(1).chain([&first]) {
                        path.line_to(place_in_canvas(corner));
                    }
                    if let Ok(path) = path.build() {
                        window.paint_path(path, ink);
                    }
                }
                for &(is_round, point) in &dots {
                    let square = Bounds::new(place_in_canvas((point.0 - 4., point.1 - 4.)), size(px(8.), px(8.)));
                    let radius = if is_round { px(4.) } else { px(2.) };
                    window.paint_quad(quad(square, radius, face, px(1.), ink, BorderStyle::Solid));
                }
            },
        )
        .absolute()
        .size_full()
    }
}

impl Focusable for Board {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for Board {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if window.scale_factor() != self.dpr {
            self.dpr = window.scale_factor();
            self.draw(cx);
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.clone();
        let locale = locale.as_str();
        let message = self.load_message(locale, &theme);
        if let Some(message) = message {
            return div().id("whiteboard-state").size_full().flex().items_center().justify_center().bg(theme.app).child(message).into_any_element();
        }
        let conflict = self.conflict_banner(locale, &theme, cx);
        let entity = cx.entity().downgrade();
        let (frame, handles) = self.handles();
        let busy = matches!(self.drag, Some(Drag::Create(_) | Drag::Marquee { .. }));
        let overlay = (!busy && self.typing.is_none()).then(|| self.overlay(frame, handles, theme.info, theme.surface));
        let marquee = self.marquee_box(&theme);
        let field = self.text_field();
        let properties = self.properties(if self.bounds.size.width < px(390.) { px(94.) } else { px(60.) }, cx);
        let cursor = match self.tool {
            Tool::Hand => CursorStyle::OpenHand,
            Tool::Select => CursorStyle::Arrow,
            Tool::Text => CursorStyle::IBeam,
            _ => CursorStyle::Crosshair,
        };
        self.interactive_canvas(&theme, cursor, cx)
            .child(measure(entity, Self::resized))
            .when(self.scene.background().is_none(), |board| board.child(self.dot_grid(&theme)))
            .when_some(self.image.clone(), |this, image| this.child(img(image).absolute().size_full()))
            .when_some(self.top.clone(), |this, image| this.child(img(image).absolute().size_full()))
            .when(self.ai_activity || self.is_presenting(), |board| board.child(super::paper::activity_wash(&theme, cx.reduce_motion())))
            .children(self.empty_hint(&theme))
            .children(self.drawing_cursor(window, &theme, cx))
            .children(overlay)
            .children(marquee)
            .children(field)
            .children(properties)
            .children(self.drawing_tools(&theme, cx))
            .child(self.canvas_controls(&theme, cx))
            .children(conflict)
            .into_any_element()
    }
}
