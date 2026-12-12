use gpui_kit::component::resolve_icon_path;
use gpui_kit::{
    App, InteractiveElement, Interactivity, IntoElement, RenderOnce, SharedString, StyleRefinement,
    Styled, Svg, Transformation, Window, svg,
};

#[derive(IntoElement)]
pub(crate) struct Glyph {
    path: SharedString,
    svg: Svg,
}

impl Glyph {
    pub(crate) fn new(path: SharedString) -> Self {
        Self { path, svg: svg() }
    }

    pub(crate) fn with_transformation(mut self, transformation: Transformation) -> Self {
        self.svg = self.svg.with_transformation(transformation);
        self
    }
}

impl Styled for Glyph {
    fn style(&mut self) -> &mut StyleRefinement {
        self.svg.style()
    }
}

impl InteractiveElement for Glyph {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.svg.interactivity()
    }
}

impl RenderOnce for Glyph {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        self.svg.path(resolve_icon_path(self.path, cx))
    }
}

pub fn mcp_server_glyph(name: &str, is_http: bool) -> &'static str {
    match name {
        "filesystem" => "FolderOpen",
        "context7" => "FileText",
        "github" => "GitBranch",
        "fetch" => "Globe",
        "memory" => "Brain",
        "sequential-thinking" => "ListChecks",
        "playwright" => "AppWindow",
        _ if is_http => "Globe",
        _ => "Server",
    }
}
