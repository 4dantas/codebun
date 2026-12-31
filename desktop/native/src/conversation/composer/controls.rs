use crate::design::i18n::effort_label;
use crate::design::kit;
use gpui_kit::base::A11yDisabledExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::spinner::Spinner;
use super::*;
use super::steer;

const MODEL_NAME_MAX_WIDTH: Pixels = px(208.);

fn account_label(name: &str, tag: Option<&str>, theme: &Theme) -> Div {
    let label = tag.and_then(|tag| name.strip_suffix(&format!(" · {tag}"))).unwrap_or(name);
    div().flex().min_w_0().items_center().gap(px(5.))
        .child(truncated(label.to_owned()))
        .children(tag.map(|tag| kit::badge(tag.to_owned(), theme.info, theme)))
}

impl Composer {
    fn option(&self, item: PopupMenuItem, checked: bool, input: Value, cx: &mut Context<Self>) -> PopupMenuItem {
        let this = cx.entity().downgrade();
        item.checked(checked)
            .on_click(move |_, window, cx| {
                if !checked {
                    let _ = this.update(cx, |this, cx| this.run("configure", input.clone(), window, cx));
                }
            })
    }

    fn agent_menu(
        &self,
        cx: &mut Context<Self>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
        let composer = cx.entity();
        let (agents, engine, locale) = (self.view.agents.clone(), self.view.engine.clone(), self.view.locale.clone());
        move |menu: PopupMenu, _, cx| {
            let items: Vec<PopupMenuItem> = composer.update(cx, |this, cx| {
                agents
                    .iter()
                    .map(|item| {
                        let current = item.id == engine;
                        let suffix = if !item.connected {
                            format!(" · {}", pick(&locale, "não conectado", "not connected"))
                        } else if !item.offered {
                            format!(" · {}", pick(&locale, "fora desta sessão", "not in this session"))
                        } else {
                            String::new()
                        };
                        let (id, label) = (item.id.clone(), item.name.clone());
                        let tag = item.account_tag.clone();
                        let entry = PopupMenuItem::element(move |_, cx| {
                            let theme = Theme::global(cx);
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .child(crate::design::art::engine_mark(&id, theme.icon.sm.into(), theme))
                                .child(account_label(&label, tag.as_deref(), theme))
                                .when(!suffix.is_empty(), |row| {
                                    row.child(div().text_color(theme.subtle).child(suffix.clone()))
                                })
                        })
                        .accessibility_label(item.name.clone());
                        this.option(entry, current, json!({ "engine": item.id }), cx)
                            .disabled(!item.offered && !current)
                    })
                    .collect()
            });
            items.into_iter().fold(menu.check_side(Side::Right), PopupMenu::item)
        }
    }

    fn render_unblock_action(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let view = &self.view;
        let locale = view.locale.as_str();
        if view.switching || view.dictation.is_some() || (view.connected && view.is_principal_connected) {
            return None;
        }
        let button = |id: &'static str, glyph: &str, label: &'static str| {
            Chip::new(id, theme, theme.muted)
                .w(theme.control.xs)
                .px(px(0.))
                .justify_center()
                .child(icon(glyph, theme.icon.sm))
                .tooltip(tip(label))
        };
        Some(if view.connected {
            button("composer-switch", "ArrowRightLeft", pick(locale, "Trocar de agente", "Switch agent"))
                .dropdown_menu_with_anchor(Anchor::BottomRight, self.agent_menu(cx))
                .into_any_element()
        } else if view.welcome {
            button("composer-folder", "FolderOpen", pick(locale, "Abrir projeto…", "Open project…"))
                .on_click(cx.listener(|this, _, window, cx| this.run("workspacePick", Value::Null, window, cx)))
                .into_any_element()
        } else {
            button("composer-connect", "Plug", pick(locale, "Conectar agentes", "Connect agents"))
                .bg(theme.accent)
                .text_color(theme.on_accent)
                .on_click(cx.listener(|this, _, _, cx| crate::conversation::agent::navigate(&this.model, "plugins", cx)))
                .into_any_element()
        })
    }

    fn controls(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let view = &self.view;
        let agent = view.agents.iter().find(|agent| agent.id == view.engine);
        let is_offline = !agent.is_some_and(|agent| agent.connected);
        let name = agent.map_or_else(|| theme.agents.name(&view.engine).to_owned(), |agent| agent.name.clone());
        let row = div()
            .flex()
            .min_w_0()
            .flex_wrap()
            .items_center()
            .gap_x(px(2.))
            .child(self.render_agent_chip(name, is_offline, &theme, cx));
        if is_offline {
            return row;
        }

        let model_chip = self.render_model_chip(&theme);
        let model_menu = self.model_picker(model_chip, window, cx);
        row.child(model_menu)
            .child(self.render_mode_chip(&theme, cx))
            .child(self.toolkit(&theme, cx))
    }

    fn render_agent_chip(&self, name: String, offline: bool, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let view = &self.view;
        let locale = view.locale.as_str();
        let tooltip = if offline {
            pick(locale, "Agente não conectado", "Agent not connected")
        } else {
            pick(locale, "Agente principal", "Main agent")
        };
        Chip::new("composer-agent", theme, if offline { theme.warning } else { theme.muted })
            .child(crate::design::art::engine_mark(&view.engine, theme.icon.xs.into(), theme))
            .child(account_label(&name, view.agents.iter().find(|agent| agent.id == view.engine)
                .and_then(|agent| agent.account_tag.as_deref()), theme))
            .when(offline, |chip| chip.child(icon("Unplug", theme.icon.xs)))
            .child(chevrons(theme))
            .toolbar_focus(tooltip, theme)
            .tooltip(tip(tooltip))
            .dropdown_menu_with_anchor(Anchor::BottomLeft, self.agent_menu(cx))
    }

    fn render_model_chip(&self, theme: &Theme) -> Chip {
        let view = &self.view;
        let locale = view.locale.as_str();
        let model_name = view
            .model_name
            .clone()
            .unwrap_or_else(|| pick(locale, "padrão", "default").to_owned());
        let mut model_chip = Chip::new("composer-model", theme, theme.muted)
            .toolbar_focus(pick(locale, "Modelo e esforço", "Model and effort"), theme)
            .tooltip(tip(pick(locale, "Modelo e esforço", "Model and effort")))
            .child(truncated(model_name).max_w(MODEL_NAME_MAX_WIDTH));
        if view.ultracode {
            model_chip = model_chip.child(render_model_badge(
                ModelBadge { glyph: "Zap", label: "Ultra Code", color: theme.accent, background: theme.accent.opacity(0.15) },
                theme,
            ));
        } else if let Some(effort) = view.effort.as_deref().filter(|_| !view.efforts.is_empty()) {
            let label = effort_label(effort, locale);
            model_chip = model_chip.child(render_model_badge(
                ModelBadge { glyph: "Gauge", label, color: theme.subtle, background: theme.raised },
                theme,
            ));
        }
        model_chip.child(chevrons(theme))
    }

    fn render_mode_chip(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let locale = self.view.locale.as_str();
        let (label, glyph) = mode_label(&self.view.mode);
        Chip::new("composer-mode", theme, theme.muted)
            .child(icon(glyph, theme.icon.xs))
            .child(truncated(label.to_owned()))
            .child(chevrons(theme))
            .toolbar_focus(pick(locale, "Modo de execução", "Run mode"), theme)
            .tooltip(tip(pick(locale, "Modo de execução", "Run mode")))
            .dropdown_menu_with_anchor(Anchor::BottomLeft, self.mode_menu(cx))
    }

    fn mode_menu(
        &self,
        cx: &mut Context<Self>,
    ) -> impl Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
        let composer = cx.entity();
        let current = self.view.mode.clone();
        let locale = self.view.locale.clone();
        move |menu: PopupMenu, _, cx| {
            let items = composer.update(cx, |this, cx| {
                [
                    (
                        "goal",
                        pick(&locale, "Persiste até concluir o objetivo", "Works until the goal is met"),
                    ),
                    (
                        "plan",
                        pick(&locale, "Planeja sem alterar arquivos", "Plans without changing files"),
                    ),
                    (
                        "auto",
                        pick(&locale, "Executa a tarefa pedida", "Runs the task you asked for"),
                    ),
                ]
                .map(|(mode, hint)| {
                    let (label, glyph) = mode_label(mode);
                    let entry = PopupMenuItem::element(move |_, cx| {
                        let theme = Theme::global(cx);
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .py(px(4.))
                            .child(kit::icon(glyph, theme.icon.sm, theme.muted))
                            .child(div().child(label).child(
                                div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(hint),
                            ))
                    })
                    .accessibility_label(format!("{label} — {hint}"));
                    this.option(
                        entry,
                        mode == current,
                        json!({ "mode": mode }),
                        cx,
                    )
                })
            });
            items.into_iter().fold(menu.check_side(Side::Right), PopupMenu::item)
        }
    }

    fn render_stop(&self, filled: bool, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let (background, foreground, hover) = if filled {
            (theme.hover, theme.fg, theme.active)
        } else {
            (theme.accent, theme.on_accent, theme.accent_hover)
        };
        let locale = &self.view.locale;
        let label = if self.view.cancelling {
            pick(locale, "Interrompendo…", "Stopping…")
        } else if filled {
            pick(locale, "Interromper execução", "Stop work")
        } else {
            pick(locale, "Interromper execução (Esc)", "Stop work (Esc)")
        };
        pill("composer-stop", theme.control.sm, theme)
            .role(Role::Button)
            .aria_label(label)
            .rounded(theme.radius)
            .bg(background)
            .text_color(foreground)
            .hover(move |style| style.bg(hover))
            .child(div().size(theme.icon.xs).rounded(theme.radius_sm).bg(foreground))
            .tooltip(tip(label))
            .when(self.view.cancelling, |button| button.opacity(0.5))
            .when(!self.view.cancelling, |button| {
                focus_toolbar_button(button, theme, background)
                    .on_click(cx.listener(|this, _, window, cx| this.stop_work(window, cx)))
            })
            .a11y_disabled(self.view.cancelling)
    }

    fn send_options(&self, draft: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let can_steer = !draft.trim().is_empty() && self.extras.pending.is_empty()
            && steer::steer_command(&self.view, draft, &self.attachments).is_some();
        let can_interrupt = self.can_interrupt_and_send(draft);
        if !can_steer && !can_interrupt {
            return None;
        }
        let locale = self.view.locale.clone();
        let label = pick(&locale, "Opções de envio", "Send options");
        let composer = cx.entity().downgrade();
        Some(Button::new("composer-send-options")
            .ghost()
            .with_size(theme.control.sm)
            .accessibility_label(label)
            .icon(icon("ChevronUp", theme.icon.sm))
            .tooltip(label)
            .dropdown_menu_with_anchor(Anchor::BottomRight, move |menu: PopupMenu, _, _| {
                let steer_composer = composer.clone();
                let interrupt_composer = composer.clone();
                menu
                    .when(can_steer, |menu| {
                        menu.item(crate::shell::entry(
                            pick(&locale, "Direcionar agora", "Steer now"),
                            "Ctrl+Enter",
                            None,
                            move |window, cx| {
                                let _ = steer_composer.update(cx, |this, cx| this.send_now(window, cx));
                            },
                        ))
                    })
                    .when(can_interrupt, |menu| menu.item(PopupMenuItem::new(
                        pick(&locale, "Interromper e enviar", "Interrupt and send"),
                    ).on_click(move |_, window, cx| {
                        let _ = interrupt_composer.update(cx, |this, cx| this.interrupt_and_send(window, cx));
                    })))
            })
            .into_any_element())
    }

    pub(super) fn toolbar(&mut self, filled: bool, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let controls = self.controls(window, cx);
        let theme = Theme::global(cx).clone();
        let attach = self.attach_menu(&theme, cx);
        let unblock = self.render_unblock_action(&theme, cx);
        let view = &self.view;
        let locale = view.locale.as_str();
        let mut bar = div()
            .mx(px(8.))
            .flex()
            .items_center()
            .gap(px(4.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .py(px(6.))
            .child(attach)
            .child(controls)
            .child(div().flex_1());
        if view.switching || self.priority_send.is_some() {
            let status = if view.switching {
                pick(locale, "Trocando de agente…", "Switching agent…")
            } else {
                pick(locale, "Confirmando mensagem na fila…", "Confirming queued message…")
            };
            bar = bar.child(
                div()
                    .id("composer-pending")
                    .role(Role::Status)
                    .aria_label(status)
                    .flex_shrink_0()
                    .child(
                        Spinner::new()
                            .icon(icon("loader-circle", theme.icon.sm))
                            .with_size(theme.icon.sm)
                            .color(theme.subtle),
                    )
                    .tooltip(tip(status)),
            );
        }
        bar = bar.children(unblock);
        let stop = view.working.then(|| self.render_stop(filled, &theme, cx));
        bar = bar.child(self.mic(&theme, cx));
        if !filled {
            return bar.children(stop);
        }
        let draft = self.input.read(cx).value();
        let can_reconnect = view.connected && !view.is_principal_connected && !view.switching;
        let enabled =
            self.extras.pending.is_empty() && (outgoing_command(view, &draft, &self.attachments).is_some() || (can_reconnect));
        let primary = !view.has_pending_card && view.connected;
        let (background, foreground) = if primary {
            (theme.accent, theme.on_accent)
        } else {
            (theme.hover, theme.fg)
        };
        let queue = queues_draft(view, &draft, &self.attachments);
        let label = send_label(view, queue);
        bar.children(self.send_options(&draft, &theme, cx)).child(
            pill("composer-send", theme.control.sm, &theme)
                .role(Role::Button)
                .aria_label(label)
                .bg(background)
                .text_color(foreground)
                .hover(|style| style.bg(if primary { theme.accent_hover } else { theme.active }))
                .when(!enabled, |this| this.opacity(0.5))
                .child(icon(if queue { "ListPlus" } else { "ArrowUp" }, theme.icon.md))
                .tooltip(tip(label))
                .when(enabled, |button| {
                    focus_toolbar_button(button, &theme, background)
                        .on_click(cx.listener(|this, _, window, cx| this.send(window, cx)))
                })
                .a11y_disabled(!enabled),
        )
        .children(stop)
    }
}

fn mode_label(mode: &str) -> (&'static str, &'static str) {
    match mode {
        "goal" => ("Goal", "Target"),
        "plan" => ("Plan", "ClipboardList"),
        _ => ("Auto", "Play"),
    }
}

struct ModelBadge<'a> {
    glyph: &'a str,
    label: &'a str,
    color: Hsla,
    background: Hsla,
}

fn render_model_badge(ModelBadge { glyph, label, color, background }: ModelBadge<'_>, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(2.))
        .flex_shrink_0()
        .rounded(theme.radius_sm)
        .bg(background)
        .px(px(4.))
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(color)
        .child(icon(glyph, theme.icon.xs))
        .child(div().font(theme.prose_font()).child(label.to_owned()))
}

#[derive(IntoElement)]
pub(crate) struct Chip {
    base: Stateful<Div>,
    open: bool,
    hover: Hsla,
    fg: Hsla,
}

impl Chip {
    pub(crate) fn new(id: &'static str, theme: &Theme, color: Hsla) -> Self {
        let base = div()
            .id(id)
            .flex()
            .h(theme.control.xs)
            .min_w_0()
            .items_center()
            .gap(px(4.))
            .rounded(theme.radius_md)
            .px(px(6.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(color);
        Self {
            base,
            open: false,
            hover: theme.hover,
            fg: theme.fg,
        }
    }

    pub(super) fn toolbar_focus(mut self, label: &'static str, theme: &Theme) -> Self {
        self.base = focus_toolbar_button(self.base.role(Role::Button).aria_label(label), theme, theme.raised);
        self
    }

    pub(crate) fn tooltip(mut self, tooltip: impl Fn(&mut Window, &mut App) -> AnyView + 'static) -> Self {
        self.base = self.base.tooltip(tooltip);
        self
    }
}

impl ParentElement for Chip {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.base.extend(elements);
    }
}

impl Styled for Chip {
    fn style(&mut self) -> &mut StyleRefinement {
        self.base.style()
    }
}

impl InteractiveElement for Chip {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.base.interactivity()
    }
}

impl Selectable for Chip {
    fn selected(mut self, selected: bool) -> Self {
        self.open = selected;
        self
    }

    fn is_selected(&self) -> bool {
        self.open
    }
}

impl StatefulInteractiveElement for Chip {}

impl DropdownMenu for Chip {}

impl RenderOnce for Chip {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let Self { base, open, hover, fg } = self;
        base.when(open, |this| this.bg(hover).text_color(fg))
            .hover(move |style| style.bg(hover).text_color(fg))
    }
}

fn send_label(view: &ComposerSnapshot, queue: bool) -> &'static str {
    let locale = view.locale.as_str();
    if view.switching {
        pick(locale, "Preparando o agente…", "Preparing the agent…")
    } else if view.connected && !view.is_principal_connected {
        pick(locale, "O agente está desconectado", "The agent is disconnected")
    } else if queue {
        pick(locale, "Enfileirar (Enter)", "Queue (Enter)")
    } else {
        pick(locale, "Enviar (Enter)", "Send (Enter)")
    }
}
