use crate::shell::preview_controls::ToolbarTool;
use std::sync::Arc;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use hayro::hayro_interpret::font::GlyphRun;
use hayro::hayro_interpret::hayro_syntax::{LoadPdfError, Pdf};
use hayro::hayro_interpret::util::{RectExt as _, TransformExt as _};
use hayro::hayro_interpret::{
    BlendMode, ClipPath, Context as Interpreter, Device, DrawMode, DrawProps, Image, ImageDrawProps, InterpreterCache,
    InterpreterSettings, SoftMask, interpret_page,
};
use hayro::kurbo::{BezPath, Rect};
use hayro::vello_cpu::color::palette::css::WHITE;

use crate::design::raster::{MAX_PIXELS, Pixels};
use super::{Status, bar, measure, notice, tool};
use crate::design::kit;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

const MIN_FIT_SCALE: f32 = 0.01;
const MIN_MANUAL_SCALE: f32 = 0.25;
const MAX_PREVIEW_SCALE: f32 = 4.;
const ZOOM_STEP: f32 = 0.25;
const MAX_RASTER_SIDE: f32 = 8192.;
const PAGE_PADDING: f32 = 16.;
const DEFAULT_PAGE_SIZE_POINTS: (f32, f32) = (612., 792.);
const BASELINE_TOLERANCE: f64 = 2.;
const WORD_GAP_MULTIPLIER: f64 = 2.2;
const MAX_ADVANCE_MULTIPLIER: f64 = 2.;
const PREVIOUS_ADVANCE_WEIGHT: f64 = 0.8;
const CURRENT_ADVANCE_WEIGHT: f64 = 0.2;
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_COPIED_TEXT_BYTES: usize = 2_000_000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fault {
    Large,
    Invalid,
    Password,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Zoom {
    Width,
    Page,
    Scale(f32),
}

pub fn wanted(zoom: Zoom, page: (f32, f32), viewport: (f32, f32)) -> f32 {
    match zoom {
        Zoom::Scale(scale) => scale,
        Zoom::Width => (viewport.0 / page.0).clamp(MIN_FIT_SCALE, MAX_PREVIEW_SCALE),
        Zoom::Page => (viewport.0 / page.0).min(viewport.1 / page.1).clamp(MIN_FIT_SCALE, MAX_PREVIEW_SCALE),
    }
}

fn classify_load_error(error: LoadPdfError) -> Fault {
    match error {
        LoadPdfError::Decryption(_) => Fault::Password,
        _ => Fault::Invalid,
    }
}

pub fn open(bytes: Arc<Vec<u8>>) -> Result<Vec<(f32, f32)>, Fault> {
    let pdf = Pdf::new(bytes).map_err(classify_load_error)?;
    let page_sizes: Vec<_> = pdf.pages().iter().map(|page| page.render_dimensions()).collect();
    if page_sizes.is_empty() { Err(Fault::Invalid) } else { Ok(page_sizes) }
}

pub fn render(bytes: Arc<Vec<u8>>, index: usize, scale: f32) -> Result<Pixels, Fault> {
    let pdf = Pdf::new(bytes).map_err(classify_load_error)?;
    let page = pdf.pages().get(index).ok_or(Fault::Invalid)?;
    let (width, height) = page.render_dimensions();
    let scale = scale.min(MAX_RASTER_SIDE / width.max(height)).min((MAX_PIXELS / (width * height)).sqrt());
    let settings = hayro::PixmapSettings { x_scale: scale, y_scale: scale, bg_color: WHITE };
    let pixmap = hayro::render(page, &hayro::RenderCache::new(), &InterpreterSettings::default(), &hayro::RenderSettings::default(), &settings);
    Ok(Pixels { width: u32::from(pixmap.width()), height: u32::from(pixmap.height()), rgba: pixmap.data_as_u8_slice().to_vec() })
}

pub fn text(bytes: Arc<Vec<u8>>) -> Result<(String, bool), Fault> {
    let pdf = Pdf::new(bytes).map_err(classify_load_error)?;
    let mut text_sink = TextSink::default();
    for page in pdf.pages().iter() {
        let cache = InterpreterCache::new();
        let transform = page.initial_transform(true).to_kurbo();
        let crop_area = page.intersected_crop_box().to_kurbo();
        let mut context = Interpreter::new(transform, crop_area, &cache, page.xref(), InterpreterSettings::default());
        interpret_page(page, &mut context, &mut text_sink);
        text_sink.text.push_str("\n\n");
        text_sink.line = None;
        if text_sink.text.len() > MAX_COPIED_TEXT_BYTES {
            return Ok((text_sink.text, true));
        }
    }
    Ok((text_sink.text.trim().to_owned(), false))
}

#[derive(Default)]
struct TextSink {
    text: String,
    line: Option<(f64, f64, f64)>,
}

impl<'a> Device<'a> for TextSink {
    fn draw_glyph_run(&mut self, run: &GlyphRun<'_, 'a>, props: DrawProps<'a>, _: &DrawMode) {
        for glyph in run.glyphs() {
            let Some(character) = glyph.as_unicode() else { continue };
            let glyph_position = (props.transform * glyph.transform()).translation();
            let mut next_average_advance = 0.;
            match self.line {
                Some((baseline, ..)) if (glyph_position.y - baseline).abs() > BASELINE_TOLERANCE => self.text.push('\n'),
                Some((_, previous_x, average_advance)) => {
                    let glyph_advance = glyph_position.x - previous_x;
                    if average_advance > 0. && glyph_advance > average_advance * WORD_GAP_MULTIPLIER && !self.text.ends_with(' ') {
                        self.text.push(' ');
                    }
                    next_average_advance = if average_advance > 0. { average_advance * PREVIOUS_ADVANCE_WEIGHT + glyph_advance.clamp(0., average_advance * MAX_ADVANCE_MULTIPLIER) * CURRENT_ADVANCE_WEIGHT } else { glyph_advance.max(0.) };
                }
                None => {}
            }
            match character {
                hayro::hayro_interpret::hayro_cmap::BfString::Char(letter) => self.text.push(letter),
                hayro::hayro_interpret::hayro_cmap::BfString::String(letters) => self.text.push_str(&letters),
            }
            self.line = Some((glyph_position.y, glyph_position.x, next_average_advance));
        }
    }
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}
    fn push_clip_path(&mut self, _: &ClipPath) {}
    fn push_transparency_group(&mut self, _: f32, _: Option<SoftMask<'a>>, _: BlendMode) {}
    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}
    fn pop_clip(&mut self) {}
    fn pop_transparency_group(&mut self) {}
    fn push_clip_rect(&mut self, _: &Rect) {}
}

pub struct PdfPreview {
    path: std::path::PathBuf,
    locale: String,
    bytes: Option<Arc<Vec<u8>>>,
    page_sizes: Vec<(f32, f32)>,
    page: usize,
    zoom: Zoom,
    viewport: Size<gpui_kit::Pixels>,
    device_scale_factor: f32,
    rendered_page: Option<(Arc<RenderImage>, f32, usize)>,
    is_loading: bool,
    pdf_fault: Option<Fault>,
    notice: Option<&'static str>,
    is_copying_text: bool,
    render_generation: usize,
    _render_task: Option<Task<()>>,
    _copy_task: Option<Task<()>>,
}

impl PdfPreview {
    pub fn new(path: std::path::PathBuf, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let mut this = Self {
            path,
            locale,
            bytes: None,
            page_sizes: Vec::new(),
            page: 0,
            zoom: Zoom::Width,
            viewport: size(px(600.), px(800.)),
            device_scale_factor: 1.,
            rendered_page: None,
            is_loading: true,
            pdf_fault: None,
            notice: None,
            is_copying_text: false,
            render_generation: 0,
            _render_task: None,
            _copy_task: None,
        };
        this.load(cx);
        this
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let path = self.path.clone();
        (self.is_loading, self.pdf_fault, self.bytes) = (true, None, None);
        let open_document_task = cx.background_spawn(async move {
            let size = std::fs::metadata(&path).map_err(|_| Fault::Other)?.len();
            if size > MAX_FILE_BYTES {
                return Err(Fault::Large);
            }
            let bytes = Arc::new(std::fs::read(&path).map_err(|_| Fault::Other)?);
            Ok((open(bytes.clone())?, bytes))
        });
        self._render_task = Some(cx.spawn(async move |this, cx| {
            let result = open_document_task.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok((page_sizes, bytes)) => {
                        (this.page_sizes, this.bytes, this.page) = (page_sizes, Some(bytes), 0);
                        this.render_current_page(cx);
                    }
                    Err(pdf_fault) => (this.pdf_fault, this.is_loading) = (Some(pdf_fault), false),
                }
                cx.notify();
            });
        }));
    }

    fn scale(&self) -> f32 {
        let page = self.page_sizes.get(self.page).copied().unwrap_or(DEFAULT_PAGE_SIZE_POINTS);
        let viewport = (f32::from(self.viewport.width) - 2. * PAGE_PADDING, f32::from(self.viewport.height) - 2. * PAGE_PADDING);
        wanted(self.zoom, page, viewport)
    }

    fn render_current_page(&mut self, cx: &mut Context<Self>) {
        let Some(bytes) = self.bytes.clone() else { return };
        self.render_generation += 1;
        let (render_generation, page, scale, device_scale_factor) = (self.render_generation, self.page, self.scale(), self.device_scale_factor);
        self.is_loading = true;
        let background_task = cx.background_spawn(async move { render(bytes, page, scale * device_scale_factor) });
        self._render_task = Some(cx.spawn(async move |this, cx| {
            let result = background_task.await;
            let _ = this.update(cx, |this, cx| {
                if this.render_generation != render_generation {
                    return;
                }
                this.is_loading = false;
                match result {
                    Ok(pixels) => {
                        if let Some((old, ..)) = this.rendered_page.take() {
                            cx.drop_image(old, None);
                        }
                        this.rendered_page = Some((pixels.image(), scale, page));
                    }
                    Err(pdf_fault) => this.pdf_fault = Some(pdf_fault),
                }
                cx.notify();
            });
        }));
    }

    fn show_page(&mut self, page: usize, cx: &mut Context<Self>) {
        if page < self.page_sizes.len() && page != self.page {
            self.page = page;
            self.render_current_page(cx);
            cx.notify();
        }
    }

    fn set_zoom(&mut self, zoom: Zoom, cx: &mut Context<Self>) {
        self.zoom = zoom;
        self.render_current_page(cx);
        cx.notify();
    }

    fn resize_viewport(&mut self, bounds: Bounds<gpui_kit::Pixels>, cx: &mut Context<Self>) {
        if bounds.size != self.viewport {
            self.viewport = bounds.size;
            if self.zoom != Zoom::Scale(self.scale()) {
                self.render_current_page(cx);
            }
        }
    }

    fn copy_document_text(&mut self, cx: &mut Context<Self>) {
        let Some(bytes) = self.bytes.clone() else { return };
        if self.is_copying_text {
            return;
        }
        (self.is_copying_text, self.notice) = (true, None);
        let background_task = cx.background_spawn(async move { text(bytes) });
        let locale = self.locale.clone();
        self._copy_task = Some(cx.spawn(async move |this, cx| {
            let result = background_task.await;
            let _ = this.update(cx, |this, cx| {
                this.is_copying_text = false;
                this.notice = Some(match result {
                    Ok((_, true)) => pick(&locale, "O texto do documento excede o limite de extração. Copie uma seleção ou use um documento menor.", "Document text exceeds the extraction limit. Copy a selection or use a smaller document."),
                    Ok((text, _)) if text.trim().is_empty() => pick(&locale, "Este PDF não contém texto selecionável. Pode ser uma digitalização; OCR não está disponível.", "This PDF contains no selectable text. It may be a scan; OCR is not available."),
                    Ok((text, _)) => {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                        pick(&locale, "Texto copiado", "Text copied")
                    }
                    Err(_) => pick(&locale, "Não foi possível copiar o texto.", "Could not copy text."),
                });
                cx.notify();
            });
        }));
        cx.notify();
    }
}

impl PdfPreview {
    fn render_toolbar(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        let is_document_open = self.bytes.is_some();
        let page_count = self.page_sizes.len();
        let displayed_scale = self.rendered_page.as_ref().map_or(self.scale(), |(_, scale, _)| *scale);
        let percent = format!("{}%", (displayed_scale * 100.).round());

        bar(theme)
            .child(tool(ToolbarTool { id: "pdf-prev", name: "ArrowLeft", label: pick(locale, "Página anterior", "Previous page"), is_active: false, is_enabled: is_document_open && self.page > 0 }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.show_page(this.page.saturating_sub(1), cx))))
            .child(div().font_family(theme.mono.clone()).text_color(theme.fg).child(format!("{} / {page_count}", if is_document_open { self.page + 1 } else { 0 })))
            .child(tool(ToolbarTool { id: "pdf-next", name: "ArrowRight", label: pick(locale, "Próxima página", "Next page"), is_active: false, is_enabled: is_document_open && self.page + 1 < page_count }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.show_page(this.page + 1, cx))))
            .child(tool(ToolbarTool { id: "pdf-out", name: "Minus", label: pick(locale, "Diminuir zoom", "Zoom out"), is_active: false, is_enabled: is_document_open && displayed_scale > MIN_MANUAL_SCALE }, theme)
                .on_click(cx.listener(move |this, _, _, cx| this.set_zoom(Zoom::Scale((displayed_scale - ZOOM_STEP).max(MIN_MANUAL_SCALE)), cx))))
            .child(div().font_family(theme.mono.clone()).text_color(theme.fg).child(percent))
            .child(tool(ToolbarTool { id: "pdf-in", name: "Plus", label: pick(locale, "Aumentar zoom", "Zoom in"), is_active: false, is_enabled: is_document_open && displayed_scale < MAX_PREVIEW_SCALE }, theme)
                .on_click(cx.listener(move |this, _, _, cx| this.set_zoom(Zoom::Scale((displayed_scale + ZOOM_STEP).min(MAX_PREVIEW_SCALE)), cx))))
            .child(tool(ToolbarTool { id: "pdf-fit", name: "FitWidth", label: pick(locale, "Ajustar à largura", "Fit width"), is_active: self.zoom == Zoom::Width, is_enabled: is_document_open }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.set_zoom(Zoom::Width, cx))))
            .child(tool(ToolbarTool { id: "pdf-page", name: "Expand", label: pick(locale, "Ajustar à página", "Fit page"), is_active: self.zoom == Zoom::Page, is_enabled: is_document_open }, theme)
                .on_click(cx.listener(|this, _, _, cx| this.set_zoom(Zoom::Page, cx))))
            .child(tool(
                ToolbarTool { id: "pdf-copy",
                name: "Copy",
                label: if self.is_copying_text { pick(locale, "Extraindo texto…", "Extracting text…") } else { pick(locale, "Copiar texto do documento", "Copy document text") },
                is_active: false,
                is_enabled: is_document_open && !self.is_copying_text },
                theme,
            )
            .on_click(cx.listener(|this, _, _, cx| this.copy_document_text(cx))))
    }

    fn fault_message(&self) -> Option<&'static str> {
        let locale = self.locale.as_str();
        self.pdf_fault.map(|pdf_fault| match pdf_fault {
            Fault::Large => pick(locale, "Este PDF excede o limite de 20 MB para visualização.", "This PDF exceeds the 20 MB preview limit."),
            Fault::Invalid => pick(locale, "PDF inválido ou incompleto. Verifique o arquivo ou escolha outro PDF.", "Invalid or incomplete PDF. Check the file or choose another PDF."),
            Fault::Password => pick(locale, "Este PDF exige uma senha. Abra uma cópia sem proteção para visualizá-lo aqui.", "This PDF requires a password. Open an unprotected copy to view it here."),
            Fault::Other => pick(locale, "Não foi possível abrir este PDF. Tente novamente ou escolha outro arquivo.", "Could not open this PDF. Try again or choose another file."),
        })
    }

    fn render_page(&self) -> Option<Div> {
        self.rendered_page.as_ref().map(|(image, scale, index)| {
            let (page_width, page_height) = self.page_sizes.get(*index).copied().unwrap_or_default();
            div()
                .mx_auto()
                .flex_shrink_0()
                .w(px(page_width * scale))
                .h(px(page_height * scale))
                .bg(gpui_kit::white())
                .child(img(image.clone()).size_full())
        })
    }

    fn render_scroll_area(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale.as_str();
        let preview = cx.entity().downgrade();
        div()
            .relative()
            .flex_1()
            .min_h_0()
            .child(measure(preview, Self::resize_viewport))
            .child(
                div()
                    .id("pdf-scroll")
                    .absolute()
                    .size_full()
                    .overflow_scroll()
                    .p(px(PAGE_PADDING))
                    .flex()
                    .flex_col()
                    .when(self.is_loading && self.pdf_fault.is_none(), |this| {
                        this.child(div().mb(px(8.)).text_color(theme.subtle).child(pick(locale, "Carregando documento…", "Loading document…")))
                    })
                    .children(self.render_page()),
            )
    }
}

impl Render for PdfPreview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if window.scale_factor() != self.device_scale_factor {
            self.device_scale_factor = window.scale_factor();
            self.render_current_page(cx);
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        div()
            .size_full()
            .flex()
            .flex_col()
            .text_size(theme.text_sm.size)
            .child(self.render_toolbar(&theme, cx))
            .when_some(self.notice, |this, text| this.child(notice(text, &theme)))
            .when_some(self.fault_message(), |this, text| {
                this.child(Status::alert(text, &theme).child(
                    kit::small_button("pdf-retry", pick(locale, "Tentar novamente", "Try again"))
                        .on_click(cx.listener(|this, _, _, cx| this.load(cx))),
                ))
            })
            .child(self.render_scroll_area(&theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{Fault, Zoom, open, render, text, wanted};

    const SAMPLE: &[u8] = include_bytes!("../../../tests/fixtures/sample.pdf");

    #[test]
    fn clamps_fit_zoom_and_keeps_manual_zoom() {
        assert_eq!(wanted(Zoom::Scale(1.5), (100., 100.), (10., 10.)), 1.5);
        assert_eq!(wanted(Zoom::Width, (200., 400.), (400., 100.)), 2.);
        assert_eq!(wanted(Zoom::Page, (200., 400.), (400., 400.)), 1.);
        assert_eq!(wanted(Zoom::Width, (10., 10.), (1000., 1000.)), 4.);
    }

    #[test]
    fn renders_a_page_and_reads_its_text() {
        let bytes = Arc::new(SAMPLE.to_vec());
        let page_sizes = open(bytes.clone()).unwrap();
        assert_eq!(page_sizes, vec![(200., 100.), (200., 100.)]);
        let pixels = render(bytes.clone(), 0, 2.).unwrap();
        assert_eq!((pixels.width, pixels.height), (400, 200));
        assert!(pixels.rgba.chunks(4).any(|pixel| pixel[0] < 100), "the text is painted");
        std::fs::write(std::env::temp_dir().join("codebun-preview-pdf.png"), pixels.png().unwrap()).unwrap();
        let (content, truncated) = text(bytes).unwrap();
        assert!(!truncated);
        assert!(content.contains("Hello PDF"), "{content:?}");
        assert!(content.contains("Second page"), "{content:?}");
    }

    #[test]
    fn an_invalid_pdf_returns_the_invalid_fault() {
        assert_eq!(open(Arc::new(b"not a pdf".to_vec())), Err(Fault::Invalid));
    }
}
