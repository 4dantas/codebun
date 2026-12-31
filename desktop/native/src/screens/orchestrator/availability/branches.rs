use super::*;

pub(super) fn wired_branch(card: Div, BranchLayout { on, position, wide }: BranchLayout, theme: &Theme) -> Div {
    const BRANCH: f32 = 24.;
    const PORT_RADIUS: Pixels = px(4.);
    const GAP: f32 = 12.;
    let BranchPosition { is_first, is_last } = position;
    let wire = theme.line_strong;
    let port_center = theme.control.lg / 2.;
    let reach = if wide && is_first { -BRANCH } else { 0. };
    let top = if is_first { 0. } else { GAP };
    let trunk = div().absolute().left(px(0.)).w(px(1.)).bg(wire).top(if is_first { port_center } else { px(0.) });
    let trunk = match is_last {
        true => trunk.h(px(top) + port_center),
        false => trunk.bottom_0(),
    };
    let twig = div().absolute().left(px(reach)).top(port_center + px(top)).w(px(BRANCH - reach)).h(px(1.)).bg(wire);
    let port = div()
        .absolute()
        .left(px(BRANCH) - PORT_RADIUS)
        .top(port_center + px(top) - PORT_RADIUS)
        .size(PORT_RADIUS * 2.)
        .rounded_full()
        .border_1()
        .border_color(if on { theme.accent } else { wire })
        .bg(if on { theme.accent } else { theme.raised });
    div()
        .relative()
        .min_w_0()
        .pl(px(BRANCH))
        .when(!is_first, |this| this.pt(px(GAP)))
        .child(trunk)
        .child(twig)
        .child(card)
        .child(port)
}
