use std::{path::PathBuf, sync::Arc};

use gpui_kit::component::{WindowExt as _, menu::ContextMenuExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Media, Source};
use crate::conversation::agent::context::basename;
use crate::design::{i18n::pick, theme::Theme};
use crate::shell::preview_controls::{bar, measure, tool};
use crate::shell::entry;

const ZOOM_FACTOR: f32 = 1.25;
const MIN_SCALE: f32 = 0.01;
const MAX_SCALE: f32 = 16.;
const MARGIN: Pixels = px(12.);
const DIALOG_MARGIN: Pixels = px(64.);
const DIALOG_CHROME: Pixels = px(180.);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Zoom {
    Fit,
    Width,
    Scale(f32),
}

impl Zoom {
    fn scale(self, picture: Size<Pixels>, viewport: Size<Pixels>) -> f32 {
        match self {
            Self::Scale(scale) => scale,
            Self::Width => ((viewport.width - MARGIN * 2.).max(px(1.)) / picture.width).min(1.),
            Self::Fit => {
                let width = (viewport.width - MARGIN * 2.).max(px(1.)) / picture.width;
                let height = (viewport.height - MARGIN * 2.).max(px(1.)) / picture.height;
                width.min(height).min(1.)
            }
        }
    }

    fn step(scale: f32, increase: bool) -> Self {
        if increase {
            Self::Scale((scale * ZOOM_FACTOR).min(MAX_SCALE))
        } else {
            Self::Scale((scale / ZOOM_FACTOR).max(MIN_SCALE.min(scale)))
        }
    }
}

fn natural_size(path: &str, dimensions: Size<DevicePixels>) -> Size<Pixels> {
    let factor = if matches!(super::picture_format(path), Some(ImageFormat::Svg)) { SMOOTH_SVG_SCALE_FACTOR } else { 1. };
    dimensions.map(|length| px(length.0.max(1) as f32 / factor))
}

fn zoom_offset(offset: Pixels, viewport: Pixels, before: Pixels, after: Pixels) -> Pixels {
    let available = (viewport - MARGIN * 2.).max(px(1.));
    let previous_limit = (before - available).max(px(0.));
    let limit = (after - available).max(px(0.));
    let distance = (offset + previous_limit / 2.) * (after / before);
    (distance - limit / 2.).clamp(-limit, px(0.))
}

pub(crate) struct ImageViewer {
    media: Media,
    source: ImageSource,
    zoom: Zoom,
    viewport: Size<Pixels>,
    scroll: ScrollHandle,
    natural: Size<Pixels>,
    drag_origin: Option<Point<Pixels>>,
}

pub(super) fn open_dialog(media: Media, window: &mut Window, cx: &mut App) {
    let title = media.path().map(basename).unwrap_or("Mermaid").to_owned();
    let viewer = ImageViewer::from_media(media, cx);
    window.open_dialog(cx, move |dialog, window, _| {
        let viewport = window.viewport_size();
        dialog.w(viewport.width - DIALOG_MARGIN).title(title.clone())
            .child(div().h((viewport.height - DIALOG_CHROME).max(px(120.))).child(viewer.clone()))
    });
}

impl ImageViewer {
    pub(crate) fn from_media(media: Media, cx: &mut App) -> Entity<Self> {
        let source = match &media.source {
            Source::File(path) => PathBuf::from(path).into(),
            Source::Diagram { picture, .. } => ImageSource::Render(picture.clone()),
        };
        Self::new(media, source, cx)
    }

    pub(crate) fn new(media: Media, source: ImageSource, cx: &mut App) -> Entity<Self> {
        let zoom = if matches!(media.source, Source::Diagram { .. }) { Zoom::Width } else { Zoom::Fit };
        cx.new(|_| Self {
            media, source, zoom, viewport: Size::default(), scroll: ScrollHandle::new(),
            natural: Size::default(), drag_origin: None,
        })
    }

    fn picture(&self, window: &mut Window, cx: &mut App) -> Option<Arc<RenderImage>> {
        match &self.source {
            ImageSource::Resource(resource) => window.use_asset::<ImgResourceLoader>(resource, cx)?.ok(),
            ImageSource::Image(image) => image.clone().use_render_image(window, cx),
            ImageSource::Render(image) => Some(image.clone()),
            ImageSource::Custom(_) => None,
        }
    }

    fn resize(&mut self, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        if bounds.size != self.viewport {
            self.viewport = bounds.size;
            cx.notify();
        }
    }

    fn set_zoom(&mut self, zoom: Zoom, cx: &mut Context<Self>) {
        let before = self.zoom.scale(self.natural, self.viewport);
        let after = zoom.scale(self.natural, self.viewport);
        let offset = self.scroll.offset();
        self.scroll.set_offset(point(
            zoom_offset(offset.x, self.viewport.width, self.natural.width * before, self.natural.width * after),
            zoom_offset(offset.y, self.viewport.height, self.natural.height * before, self.natural.height * after),
        ));
        self.zoom = zoom;
        self.drag_origin = None;
        cx.notify();
    }

    fn draggable(&self, canvas: Stateful<Div>, cx: &mut Context<Self>) -> Stateful<Div> {
        let cursor = if self.drag_origin.is_some() { CursorStyle::ClosedHand } else { CursorStyle::OpenHand };
        canvas.cursor(cursor)
            .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, _, cx| {
                this.drag_origin = Some(event.position - this.scroll.offset());
                cx.notify();
            }))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                if let Some(origin) = this.drag_origin && event.pressed_button == Some(MouseButton::Left) {
                    this.scroll.set_offset(event.position - origin);
                    cx.notify();
                }
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::end_drag))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::end_drag))
    }

    fn end_drag(&mut self, _: &MouseUpEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.drag_origin.take().is_some() {
            cx.notify();
        }
    }

    fn toolbar(&self, scale: f32, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.media.model.read(cx).store.locale();
        let decrease = pick(locale, "Diminuir zoom", "Zoom out");
        let increase = pick(locale, "Aumentar zoom", "Zoom in");
        let fit = pick(locale, "Ajustar à janela", "Fit to window");
        let original = pick(locale, "Tamanho original", "Actual size");
        let copy = pick(locale, "Copiar imagem", "Copy image");
        bar(theme)
            .child(tool("picture-out", "ZoomOut", decrease, false, scale > MIN_SCALE, theme)
                .on_click(cx.listener(move |this, _, _, cx| this.set_zoom(Zoom::step(scale, false), cx))))
            .child(div().w(px(48.)).text_center().font_family(theme.mono.clone()).child(format!("{:.0}%", scale * 100.)))
            .child(tool("picture-in", "ZoomIn", increase, false, scale < MAX_SCALE, theme)
                .on_click(cx.listener(move |this, _, _, cx| this.set_zoom(Zoom::step(scale, true), cx))))
            .child(tool("picture-fit", "Expand", fit, self.zoom == Zoom::Fit, true, theme)
                .on_click(cx.listener(|this, _, _, cx| this.set_zoom(Zoom::Fit, cx))))
            .when(matches!(self.media.source, Source::Diagram { .. }), |bar| {
                let width = pick(locale, "Ajustar à largura", "Fit width");
                bar.child(tool("picture-width", "FitWidth", width, self.zoom == Zoom::Width, true, theme)
                    .on_click(cx.listener(|this, _, _, cx| this.set_zoom(Zoom::Width, cx))))
            })
            .child(tool("picture-reset", "ScanSearch", original, self.zoom == Zoom::Scale(1.), true, theme)
                .on_click(cx.listener(|this, _, _, cx| this.set_zoom(Zoom::Scale(1.), cx))))
            .child(tool("picture-copy", "Copy", copy, false, true, theme)
                .on_click(cx.listener(|this, _, window, cx| this.media.copy_image(window, cx))))
    }

    fn canvas(&self, picture: Arc<RenderImage>, scale: f32, cx: &mut Context<Self>) -> AnyElement {
        let dimensions = self.natural.map(|length| length * scale);
        let available = self.viewport.map(|extent| extent - MARGIN * 2.);
        let can_pan = dimensions.width > available.width || dimensions.height > available.height;
        let media = self.media.clone();
        let viewer = cx.weak_entity();
        div().id("picture-scroll").size_full().overflow_scroll().track_scroll(&self.scroll).flex().p(MARGIN)
            .when(can_pan, |canvas| self.draggable(canvas, cx))
            .child(div().flex_shrink_0().flex().items_center().justify_center()
                .w(dimensions.width.max(available.width)).h(dimensions.height.max(available.height))
                .child(img(picture).w(dimensions.width).h(dimensions.height).object_fit(ObjectFit::Contain)))
            .context_menu(move |menu, _, cx| {
                let locale = media.model.read(cx).store.locale();
                let mut menu = media.file_action(media.image_copy_action(menu, cx), cx).separator();
                for (label, icon, zoom) in [
                    (pick(locale, "Aumentar zoom", "Zoom in"), "ZoomIn", Zoom::step(scale, true)),
                    (pick(locale, "Diminuir zoom", "Zoom out"), "ZoomOut", Zoom::step(scale, false)),
                    (pick(locale, "Tamanho original", "Actual size"), "ScanSearch", Zoom::Scale(1.)),
                    (pick(locale, "Ajustar à janela", "Fit to window"), "Expand", Zoom::Fit),
                ] {
                    let viewer = viewer.clone();
                    menu = menu.item(entry(label, "", Some(icon), move |_, cx| {
                        let _ = viewer.update(cx, |viewer, cx| viewer.set_zoom(zoom, cx));
                    }));
                }
                menu
            }).into_any_element()
    }
}

impl Render for ImageViewer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let Some(picture) = self.picture(window, cx) else {
            let locale = self.media.model.read(cx).store.locale();
            let unavailable = pick(locale, "Não foi possível exibir a imagem.", "Could not display the image.");
            let image = img(self.source.clone()).size_full().object_fit(ObjectFit::ScaleDown)
                .with_fallback(move || div().p(MARGIN).text_color(theme.muted).child(unavailable).into_any_element());
            return self.media.clone().with_menu(div().id("picture-loading").size_full().child(image));
        };
        self.natural = natural_size(self.media.path().unwrap_or_default(), picture.size(0));
        let scale = self.zoom.scale(self.natural, self.viewport);
        let toolbar = self.toolbar(scale, &theme, cx);
        let canvas = self.canvas(picture, scale, cx);
        div().size_full().flex().flex_col()
            .child(toolbar)
            .child(div().relative().flex_1().min_h_0().overflow_hidden()
                .child(measure(cx.weak_entity(), Self::resize))
                .child(div().absolute().size_full().child(canvas)))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn diagrams_fit_the_width_without_shrinking_long_sequences_to_one_screen() {
        let viewport = size(px(624.), px(324.));
        let sequence = size(px(1200.), px(2400.));
        assert_eq!(Zoom::Width.scale(sequence, viewport), 0.5);
        assert_eq!(Zoom::Fit.scale(sequence, viewport), 0.125);
        assert_eq!(Zoom::Width.scale(size(px(120.), px(600.)), viewport), 1.);
    }

    #[test]
    fn fit_never_stretches_and_scales_to_the_shorter_axis() {
        let viewport = size(px(624.), px(324.));
        assert_eq!(Zoom::Fit.scale(size(px(50.), px(100.)), viewport), 1.);
        assert_eq!(Zoom::Fit.scale(size(px(600.), px(600.)), viewport), 0.5);
        assert_eq!(Zoom::Fit.scale(size(px(1200.), px(50.)), viewport), 0.5);
    }

    #[test]
    fn svg_zoom_uses_logical_dimensions() {
        let bitmap = size(DevicePixels(200), DevicePixels(100));
        assert_eq!(natural_size("label.SVG", bitmap), size(px(100.), px(50.)));
        assert_eq!(natural_size("label.png", bitmap), size(px(200.), px(100.)));
    }

    #[test]
    fn zoom_keeps_the_same_point_in_the_middle_and_stops_at_the_edges() {
        let viewport = px(424.);
        assert_eq!(zoom_offset(px(0.), viewport, px(200.), px(600.)), px(-100.));
        assert_eq!(zoom_offset(px(-50.), viewport, px(600.), px(1200.)), px(-300.));
        assert_eq!(zoom_offset(px(-100.), viewport, px(600.), px(200.)), px(0.));
        assert_eq!(zoom_offset(px(-600.), viewport, px(1000.), px(500.)), px(-100.));
    }

    #[test]
    fn zoom_steps_reverse_and_respect_bounds() {
        let Zoom::Scale(enlarged) = Zoom::step(1., true) else { panic!() };
        assert_eq!(Zoom::step(enlarged, false), Zoom::Scale(1.));
        assert_eq!(Zoom::step(MAX_SCALE, true), Zoom::Scale(MAX_SCALE));
        assert_eq!(Zoom::step(MIN_SCALE, false), Zoom::Scale(MIN_SCALE));
        assert_eq!(Zoom::step(0.005, false), Zoom::Scale(0.005));
    }
}
