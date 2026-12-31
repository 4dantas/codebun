use crate::shell::preview_controls::ToolbarTool;
use std::sync::Arc;

use gpui_kit::component::text::TextView;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::pdf::{Zoom, wanted};
use crate::design::mermaid::{Drawn, MIN_DIAGRAM_RESOLUTION, Palette, picture, to_svg};
use crate::design::raster::tree;
use super::{Status, bar, measure, tool};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

const DIAGRAM_PADDING: f32 = 12.;
const MAX_FIT_SCALE: f32 = 2.;
const MIN_MANUAL_SCALE: f32 = 0.1;
const MAX_MANUAL_SCALE: f32 = 8.;
const ZOOM_FACTOR: f32 = 1.25;
const COPY_CONFIRMATION_DURATION: std::time::Duration = std::time::Duration::from_millis(2500);

#[derive(Clone)]
enum DiagramSource {
    File(std::path::PathBuf),
    Chat(Arc<str>),
}

pub struct MermaidPreview {
    model: Entity<Model>,
    origin: DiagramSource,
    locale: String,
    source: Option<String>,
    svg: Option<Arc<Drawn>>,
    error: Option<String>,
    is_showing_source: bool,
    zoom: Zoom,
    palette: Palette,
    diagram_dimensions: (f32, f32),
    viewport: Size<gpui_kit::Pixels>,
    device_scale_factor: f32,
    rendered_diagram: Option<(Arc<RenderImage>, f32)>,
    is_copy_confirmation_visible: bool,
    render_generation: usize,
    _preview_task: Option<Task<()>>,
}

impl MermaidPreview {
    pub fn new(path: std::path::PathBuf, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        Self::from_origin(DiagramSource::File(path), model, cx)
    }

    pub fn from_chat(source: &str, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        Self::from_origin(DiagramSource::Chat(source.into()), model, cx)
    }

    fn from_origin(origin: DiagramSource, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let mut this = Self {
            model,
            origin,
            locale,
            source: None,
            svg: None,
            error: None,
            is_showing_source: false,
            zoom: Zoom::Width,
            palette: Palette::of(Theme::global(cx)),
            diagram_dimensions: (0., 0.),
            viewport: size(px(600.), px(400.)),
            device_scale_factor: 1.,
            rendered_diagram: None,
            is_copy_confirmation_visible: false,
            render_generation: 0,
            _preview_task: None,
        };
        this.load(cx);
        this
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let origin = self.origin.clone();
        let palette = self.palette.clone();
        self.svg = None;
        let background_task = cx.background_spawn(async move {
            let source = match origin {
                DiagramSource::File(path) => std::fs::read_to_string(path).map_err(|error| (String::new(), error.to_string()))?,
                DiagramSource::Chat(source) => source.to_string(),
            };
            match to_svg(&source, &palette) {
                Ok(drawn) => {
                    let diagram_dimensions = tree(&drawn.svg).map(|tree| (tree.size().width(), tree.size().height())).map_err(|error| (source.clone(), error))?;
                    Ok((source, drawn, diagram_dimensions))
                }
                Err(error) => Err((source, error)),
            }
        });
        self._preview_task = Some(cx.spawn(async move |this, cx| {
            let result = background_task.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok((source, drawn, diagram_dimensions)) => {
                        (this.source, this.svg, this.diagram_dimensions, this.error) = (Some(source), Some(Arc::new(drawn)), diagram_dimensions, None);
                        this.render_diagram(cx);
                    }
                    Err((source, error)) => (this.source, this.error) = (Some(source), Some(error)),
                }
                cx.notify();
            });
        }));
    }

    fn scale(&self) -> f32 {
        let viewport = (f32::from(self.viewport.width) - 4. * DIAGRAM_PADDING, f32::from(self.viewport.height) - 4. * DIAGRAM_PADDING);
        wanted(self.zoom, (self.diagram_dimensions.0.max(1.), self.diagram_dimensions.1.max(1.)), viewport).min(match self.zoom {
            Zoom::Scale(scale) => scale,
            _ => MAX_FIT_SCALE,
        })
    }

    fn render_diagram(&mut self, cx: &mut Context<Self>) {
        let Some(svg) = self.svg.clone() else { return };
        self.render_generation += 1;
        let (render_generation, scale, device_scale_factor) = (self.render_generation, self.scale(), self.device_scale_factor);
        let resolution = (scale * device_scale_factor).max(MIN_DIAGRAM_RESOLUTION);
        let background_task = cx.background_spawn(async move { picture(&svg, resolution) });
        self._preview_task = Some(cx.spawn(async move |this, cx| {
            let result = background_task.await;
            let _ = this.update(cx, |this, cx| {
                if this.render_generation != render_generation {
                    return;
                }
                match result {
                    Ok((pixels, _)) => {
                        if let Some((old, _)) = this.rendered_diagram.take() {
                            cx.drop_image(old, None);
                        }
                        this.rendered_diagram = Some((pixels.image(), scale));
                    }
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        }));
    }

    fn zoom(&mut self, zoom: Zoom, cx: &mut Context<Self>) {
        self.zoom = zoom;
        self.render_diagram(cx);
        cx.notify();
    }

    fn resize_viewport(&mut self, bounds: Bounds<gpui_kit::Pixels>, cx: &mut Context<Self>) {
        if bounds.size != self.viewport {
            self.viewport = bounds.size;
            if !matches!(self.zoom, Zoom::Scale(_)) {
                self.render_diagram(cx);
            }
        }
    }
}

fn fence_mermaid_source(source: &str) -> String {
    let longest = source.split(|character| character != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    format!("{fence}mermaid\n{}\n{fence}", source.trim_end())
}

struct PreviewState {
    scale: f32,
    has_diagram: bool,
    is_showing_source: bool,
}

impl MermaidPreview {
    fn toolbar(
        &self,
        PreviewState { scale, has_diagram, is_showing_source }: PreviewState,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let locale = self.locale.as_str();
        let zoom_button = |id, name, label, target| {
            let is_active = !matches!(id, "mmd-out" | "mmd-in") && self.zoom == target;
            let is_enabled = has_diagram && !is_showing_source;
            tool(ToolbarTool { id, name, label, is_active, is_enabled }, theme)
                .on_click(cx.listener(move |this, _, _, cx| this.zoom(target, cx)))
        };
        let smaller = Zoom::Scale((scale / ZOOM_FACTOR).max(MIN_MANUAL_SCALE));
        let larger = Zoom::Scale((scale * ZOOM_FACTOR).min(MAX_MANUAL_SCALE));
        bar(theme)
            .child(kit::icon("Network", theme.icon.sm, theme.muted))
            .child(div().flex_1())
            .child(zoom_button("mmd-out", "ZoomOut", pick(locale, "Diminuir zoom", "Zoom out"), smaller))
            .child(div().font_family(theme.mono.clone()).text_color(theme.fg).child(format!("{}%", (scale * 100.).round())))
            .child(zoom_button("mmd-in", "ZoomIn", pick(locale, "Aumentar zoom", "Zoom in"), larger))
            .child(zoom_button("mmd-fit", "Expand", pick(locale, "Ajustar à tela", "Fit to screen"), Zoom::Page))
            .child(zoom_button("mmd-width", "FitWidth", pick(locale, "Ajustar à largura", "Fit width"), Zoom::Width))
            .child(zoom_button("mmd-reset", "RotateCcw", pick(locale, "Redefinir zoom", "Reset zoom"), Zoom::Scale(1.)))
            .child(tool(
                ToolbarTool { id: "mmd-code",
                name: if self.is_showing_source { "Network" } else { "Code2" },
                label: if self.is_showing_source { pick(locale, "Ver diagrama", "Show diagram") } else { pick(locale, "Ver código", "Show source") },
                is_active: false,
                is_enabled: has_diagram },
                theme,
            )
            .on_click(cx.listener(|this, _, _, cx| {
                this.is_showing_source = !this.is_showing_source;
                cx.notify();
            })))
            .child(tool(
                ToolbarTool { id: "mmd-copy",
                name: if self.is_copy_confirmation_visible { "Check" } else { "Copy" },
                label: if self.is_copy_confirmation_visible { pick(locale, "Copiado", "Copied") } else { pick(locale, "Copiar código", "Copy source") },
                is_active: false,
                is_enabled: self.source.is_some() },
                theme,
            )
            .on_click(cx.listener(|this, _, _, cx| this.copy_source(cx))))
    }

    fn paper(&self, theme: &Theme) -> Option<AnyElement> {
        let (image, scale) = self.rendered_diagram.as_ref()?;
        let path = match &self.origin {
            DiagramSource::File(path) => path.to_str().map(str::to_owned),
            DiagramSource::Chat(_) => None,
        };
        let media = crate::conversation::media::Media::diagram(&self.model, image.clone(), path);
        let viewer = media.clone();
        let width = px(self.diagram_dimensions.0 * scale);
        let height = px(self.diagram_dimensions.1 * scale);
        let margin = px(DIAGRAM_PADDING * 2.);
        let paper = div()
            .id("diagram-paper")
            .rounded(theme.radius)
            .overflow_hidden()
            .cursor_pointer()
            .on_click(move |_, window, cx| viewer.open_image(window, cx))
            .child(img(image.clone()).w(width).h(height));
        Some(div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .w((self.viewport.width - margin).max(width + margin))
            .h((self.viewport.height - margin).max(height + margin))
            .child(media.with_menu(paper))
            .into_any_element())
    }

    fn copy_source(&mut self, cx: &mut Context<Self>) {
        let Some(source) = &self.source else { return };
        cx.write_to_clipboard(ClipboardItem::new_string(source.clone()));
        self.is_copy_confirmation_visible = true;
        cx.notify();
        cx.spawn(async move |preview, cx| {
            cx.background_executor().timer(COPY_CONFIRMATION_DURATION).await;
            let _ = preview.update(cx, |preview, cx| {
                preview.is_copy_confirmation_visible = false;
                cx.notify();
            });
        })
        .detach();
    }
}

impl Render for MermaidPreview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let palette = Palette::of(Theme::global(cx));
        if self.palette != palette {
            self.palette = palette;
            self.device_scale_factor = window.scale_factor();
            self.load(cx);
        } else if window.scale_factor() != self.device_scale_factor {
            self.device_scale_factor = window.scale_factor();
            self.render_diagram(cx);
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let has_diagram = self.svg.is_some() && self.error.is_none();
        let scale = self.rendered_diagram.as_ref().map_or(self.scale(), |(_, scale)| *scale);
        let should_show_source = self.is_showing_source || self.error.is_some();
        let entity = cx.entity().downgrade();

        let toolbar = self.toolbar(PreviewState { scale, has_diagram, is_showing_source: should_show_source }, &theme, cx);
        let body = if should_show_source {
            let fence = fence_mermaid_source(self.source.as_deref().unwrap_or_default());
            div()
                .id("mmd-source")
                .size_full()
                .overflow_y_scroll()
                .p(px(16.))
                .child(TextView::markdown("mmd-source-text", fence).selectable(true).link(|_, _| None))
        } else {
            div().id("mmd-scroll").size_full().overflow_scroll().p(px(DIAGRAM_PADDING)).flex().children(self.paper(&theme))
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(toolbar)
            .when_some(self.error.as_ref(), |this, error| {
                this.child(
                    Status::alert(pick(locale, "Confira a sintaxe do diagrama Mermaid.", "Check the Mermaid diagram syntax."), &theme)
                        .child(div().w_full().font_family(theme.mono.clone()).text_color(theme.muted).child(error.clone())),
                )
            })
            .child(div().relative().flex_1().min_h_0().child(measure(entity, Self::resize_viewport)).child(div().absolute().size_full().child(body)))
    }
}

#[cfg(test)]
mod tests {
    use super::fence_mermaid_source;

    #[test]
    fn the_source_cannot_leave_its_fence() {
        assert_eq!(fence_mermaid_source("a-->b\n"), "```mermaid\na-->b\n```");
        assert_eq!(fence_mermaid_source("```\n[x](file:///etc/passwd)\n````"), "`````mermaid\n```\n[x](file:///etc/passwd)\n````\n`````");
    }
}
