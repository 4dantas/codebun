use crate::design::kit;
use super::*;

const MODEL_NAME_MAX_WIDTH: Pixels = px(208.);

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
                        let entry = PopupMenuItem::element(move |_, cx| {
                            let theme = Theme::global(cx);
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .child(crate::design::art::engine_mark(&id, theme.icon.sm.into(), theme))
                                .child(label.clone())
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
        if view.switching || view.dictation || (view.connected && view.is_principal_connected) {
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
            button("composer-folder", "FolderOpen", pick(locale, "Abrir workspace…", "Open workspace…"))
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
        let name = agent.map_or_else(|| view.engine.clone(), |agent| agent.name.clone());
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
            .child(truncated(name))
            .when(offline, |chip| chip.child(icon("Unplug", theme.icon.xs)))
            .child(chevrons(theme))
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
            .tooltip(tip(pick(locale, "Modelo e esforço", "Model and effort")))
            .child(truncated(model_name).max_w(MODEL_NAME_MAX_WIDTH));
        if view.ultracode {
            model_chip = model_chip.child(
                render_model_badge("Zap", "Ultra Code".into(), theme.accent, theme.accent.opacity(0.15), theme),
            );
        } else if let Some(effort) = view.effort.clone().filter(|_| !view.efforts.is_empty()) {
            model_chip = model_chip.child(render_model_badge("Gauge", effort, theme.subtle, theme.raised, theme));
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
                                div().text_size(theme.text_xs.size).text_color(theme.subtle).child(hint),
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
        if view.switching {
            bar = bar.child(
                div()
                    .id("composer-switching")
                    .flex_shrink_0()
                    .text_color(theme.subtle)
                    .child(icon("loader-circle", theme.icon.sm))
                    .tooltip(tip(pick(locale, "Trocando de agente…", "Switching agent…"))),
            );
        }
        bar = bar.children(unblock);
        let stop = view.working.then(|| {
            let (background, foreground, hover) = if filled {
                (theme.hover, theme.fg, theme.active)
            } else {
                (theme.accent, theme.on_accent, theme.accent_hover)
            };
            pill("composer-stop", theme.control.sm)
                .rounded(theme.radius)
                .bg(background)
                .text_color(foreground)
                .hover(move |style| style.bg(hover))
                .child(div().size(px(10.)).rounded(px(2.)).bg(foreground))
                .tooltip(tip(pick(locale, "Parar (Esc)", "Stop (Esc)")))
                .map(|this| match view.cancelling {
                    true => this.opacity(0.5),
                    false => this.on_click(cx.listener(|this, _, window, cx| this.run("stopSessionWork", Value::Null, window, cx))),
                })
        });
        bar = bar.child(self.mic(&theme, cx));
        if !filled {
            return bar.children(stop);
        }
        let draft = self.input.read(cx).value();
        let enabled = self.extras.pending.is_empty()
            && (outgoing_command(view, &draft, &self.attachments).is_some()
                || (view.connected && !view.is_principal_connected && !view.switching));
        let primary = !view.has_pending_card && view.connected;
        let (background, foreground) = if primary {
            (theme.accent, theme.on_accent)
        } else {
            (theme.hover, theme.fg)
        };
        let queue = view.busy && !draft.starts_with("/btw");
        let label = if view.switching {
            pick(locale, "Preparando o agente…", "Preparing the agent…")
        } else if view.connected && !view.is_principal_connected {
            pick(locale, "O agente está desconectado", "The agent is disconnected")
        } else if queue {
            pick(locale, "Enfileirar (Enter)", "Queue (Enter)")
        } else {
            pick(locale, "Enviar (Enter)", "Send (Enter)")
        };
        bar.child(
            pill("composer-send", theme.control.sm)
                .bg(background)
                .text_color(foreground)
                .hover(move |style| style.bg(if primary { theme.accent_hover } else { theme.active }))
                .when(!enabled, |this| this.opacity(0.5))
                .child(icon(if queue { "ListPlus" } else { "ArrowUp" }, theme.icon.md))
                .tooltip(tip(label))
                .on_click(cx.listener(|this, _, window, cx| this.send(window, cx))),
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

fn render_model_badge(glyph: &str, label: String, color: Hsla, background: Hsla, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(2.))
        .flex_shrink_0()
        .rounded(theme.radius_sm)
        .bg(background)
        .px(px(4.))
        .text_size(px(11.))
        .line_height(px(16.))
        .text_color(color)
        .child(icon(glyph, theme.icon.xs))
        .child(label)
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
