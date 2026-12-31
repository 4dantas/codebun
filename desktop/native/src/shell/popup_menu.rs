use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::menu::PopupMenu;
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::component::Icon;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::design::key_badge::{is_shortcut, keys};

pub(crate) struct Popup {
    id: &'static str,
    menu: Entity<PopupMenu>,
    previous: Option<FocusHandle>,
    _dismissed: Subscription,
}

pub(crate) type PopupSlot<V> = fn(&mut V) -> &mut Option<Popup>;

pub(super) const MENU_WIDTH: f32 = 360.;

pub(super) fn with_menu_width(menu: PopupMenu) -> PopupMenu {
    menu.min_w(px(224.)).max_w(px(MENU_WIDTH))
}

pub(crate) struct MenuAnchor<'a, V: 'static> {
    pub(crate) view: &'a mut V,
    pub(crate) slot: PopupSlot<V>,
    pub(crate) id: &'static str,
}

pub(crate) fn toggle_menu<V: 'static>(
    MenuAnchor { view, slot, id }: MenuAnchor<'_, V>,
    window: &mut Window,
    cx: &mut Context<V>,
    build: impl FnOnce(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu,
) {
    cx.notify();
    if let Some(open) = slot(view).take() {
        if let Some(previous) = &open.previous {
            previous.focus(window, cx);
        }
        if open.id == id {
            return;
        }
    }
    let previous = window.focused(cx);
    let menu = PopupMenu::build(window, cx, |menu, window, cx| build(with_menu_width(menu), window, cx));
    let dismissed = cx.subscribe_in(&menu, window, move |view, menu, _: &DismissEvent, window, cx| {
        if slot(view).as_ref().is_some_and(|open| open.menu == *menu) {
            let open = slot(view).take();
            if menu.focus_handle(cx).contains_focused(window, cx)
                && let Some(previous) = open.and_then(|open| open.previous)
            {
                previous.focus(window, cx);
            }
            cx.notify();
        }
    });
    menu.focus_handle(cx).focus(window, cx);
    *slot(view) = Some(Popup { id, menu, previous, _dismissed: dismissed });
}

pub(super) fn is_menu_open(open: &Option<Popup>, id: &str) -> bool {
    open.as_ref().is_some_and(|open| open.id == id)
}

pub(crate) fn menu_at(open: &Option<Popup>, id: &str, anchor: Anchor) -> Option<Div> {
    let menu = open.as_ref().filter(|open| open.id == id)?.menu.clone();
    let place = div().absolute();
    let place = match anchor {
        Anchor::BottomLeft => place.left_0().top(px(-4.)),
        Anchor::BottomRight => place.right_0().top(px(-4.)),
        Anchor::TopRight => place.right_0().bottom(px(-4.)),
        _ => place.left_0().bottom(px(-4.)),
    };
    Some(place.child(
        deferred(
            anchored().anchor(anchor).snap_to_window_with_margin(px(8.)).child(
                div().occlude().on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()).child(menu),
            ),
        )
        .with_priority(2),
    ))
}

pub(crate) fn entry(
    label: impl Into<SharedString>,
    hint: impl Into<SharedString>,
    icon: Option<&str>,
    click: impl Fn(&mut Window, &mut App) + 'static,
) -> PopupMenuItem {
    let item = menu_entry(label, hint, click);
    let defaults = Theme::default();
    let icon_size = rems(f32::from(defaults.icon.md) / f32::from(defaults.font_size));
    match icon {
        Some(name) => item.icon(Icon::default().path(kit::icon_path(name)).size(icon_size)),
        None => item,
    }
}

pub(crate) struct MenuLabel<'a, Label, Hint> {
    pub(crate) label: Label,
    pub(crate) hint: Hint,
    pub(crate) icon: Option<&'a str>,
}

pub(super) fn entry_with_icon_size(
    icon_size: Pixels,
    MenuLabel { label, hint, icon }: MenuLabel<'_, impl Into<SharedString>, impl Into<SharedString>>,
    click: impl Fn(&mut Window, &mut App) + 'static,
) -> PopupMenuItem {
    let item = menu_entry(label, hint, click);
    match icon {
        Some(name) => item.icon(Icon::default().path(kit::icon_path(name)).with_size(icon_size)),
        None => item,
    }
}

fn menu_entry(
    label: impl Into<SharedString>,
    hint: impl Into<SharedString>,
    click: impl Fn(&mut Window, &mut App) + 'static,
) -> PopupMenuItem {
    let (label, hint): (SharedString, SharedString) = (label.into(), hint.into());
    let name = label.clone();
    PopupMenuItem::element(move |_, cx| {
        let theme = Theme::global(cx);
        div()
            .flex_1()
            .min_w_0()
            .max_w(px(MENU_WIDTH - 48.))
            .min_h(theme.control.md)
            .flex()
            .items_center()
            .justify_between()
            .gap(px(16.))
            .child(div().min_w_0().truncate().child(label.clone()))
            .map(|row| match is_shortcut(&hint) {
                true => row.child(keys(&hint, theme)),
                false => row.child(
                    div().flex_shrink_0().max_w(relative(0.5)).truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(hint.clone()),
                ),
            })
    })
    .accessibility_label(name)
    .on_click(move |_, window, cx| click(window, cx))
}

pub(super) fn icon_or_check_mark(icon: &str, checked: bool) -> Option<&str> {
    Some(if checked { "Check" } else { icon })
}
