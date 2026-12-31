use crate::screens::extensions::ui::IconButtonLabel;
use super::*;
use crate::design::art::{self, Art};

const MODES: [&str; 2] = ["auto", "isolated"];
const MIN_MODE_WIDTH: Pixels = px(280.);
const ILLUSTRATION_WIDTH: Pixels = px(108.);
const ILLUSTRATION_HEIGHT: Pixels = px(72.);

fn mode_name(mode: &str, locale: &str) -> &'static str {
    match mode {
        "isolated" => pick(locale, "Dedicado", "Dedicated"),
        _ => pick(locale, "Híbrido", "Hybrid"),
    }
}

struct ModeContent {
    drawing: Art,
    tagline: &'static str,
    description: &'static str,
}

fn mode_content(mode: &str, locale: &str) -> ModeContent {
    match mode {
        "isolated" => ModeContent {
            drawing: Art::IsolatedExecution,
            tagline: pick(locale, "Só máquinas remotas", "Remote machines only"),
            description: pick(locale,
                "Tudo roda só nas máquinas remotas ativadas. Nada roda neste computador.",
                "Everything runs only on enabled remote machines. Nothing runs on this computer."),
        },
        _ => ModeContent {
            drawing: Art::AutomaticExecution,
            tagline: pick(locale, "Este computador + máquinas remotas", "This computer + remote machines"),
            description: pick(locale,
                "O agente principal fica neste computador. Os subagentes trabalham aqui e nas máquinas remotas ativadas.",
                "The principal agent stays on this computer. Subagents work here and on enabled remote machines."),
        },
    }
}

struct PlacementChip {
    glyph: &'static str,
    label: String,
    is_waiting: bool,
}

struct PlacementGroup {
    role: &'static str,
    chips: Vec<PlacementChip>,
}

impl ExecutionPage<'_> {
    pub(super) fn selected_mode(&self) -> &'static str {
        if self.requires_isolation() || self.own()["mode"] == "isolated" { "isolated" } else { "auto" }
    }

    fn requires_isolation(&self) -> bool {
        self.inherited("mode").is_some_and(|mode| mode == "isolated")
    }

    fn mode_card(&self, mode: &'static str, cx: &mut Context<Execution>) -> Stateful<Div> {
        let (theme, scope) = (self.theme, self.scope);
        let title = mode_name(mode, self.locale);
        let content = mode_content(mode, self.locale);
        let is_selected = self.selected_mode() == mode;
        let is_locked = self.requires_isolation() && !is_selected;
        let marker = if is_locked { "Lock" } else if is_selected { "CheckCircle2" } else { "Circle" };
        let card = div().id(mode).relative().flex_1().min_w(MIN_MODE_WIDTH).p(px(14.)).flex().items_center().gap(px(14.))
            .rounded(theme.radius_xl).border_1()
            .border_color(if is_selected { theme.info } else { theme.line })
            .bg(if is_selected { theme.info.opacity(0.09) } else { theme.surface })
            .tooltip(ui::wrapped_tooltip(content.description, theme))
            .child(div().absolute().top(px(12.)).right(px(12.))
                .child(kit::icon(marker, theme.icon.md, if is_selected { theme.info } else { theme.muted })))
            .child(art::spot(content.drawing, true, theme).w(ILLUSTRATION_WIDTH).h(ILLUSTRATION_HEIGHT))
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(2.))
                .child(div().text_size(theme.text_md.size).font_weight(FontWeight::SEMIBOLD).child(title))
                .child(ui::note(content.tagline, theme).text_color(theme.muted)));
        if is_locked { return card.opacity(0.65); }
        let card = kit::focusable_choice(card, format!("{title}. {}", content.description), is_selected, theme);
        if self.is_saving || is_selected { return card; }
        let hover = theme.hover;
        card.cursor_pointer().hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |view, _, window, cx| {
                view.save_settings(scope, Change::Field("mode", Some(json!(mode))), window, cx);
            }))
    }

    fn mode_inheritance_labels(&self) -> (&'static str, &'static str, &'static str) {
        let locale = self.locale;
        if self.inherits_from_space("mode") {
            (
                pick(locale, "Modo Dedicado obrigatório no espaço", "Dedicated mode required by space"),
                pick(locale, "Usando o modo do espaço", "Using space mode"),
                pick(locale, "Usar modo do espaço", "Use space mode"),
            )
        } else {
            (
                pick(locale, "Modo Dedicado obrigatório no Global", "Dedicated mode required globally"),
                pick(locale, "Usando o modo global", "Using global mode"),
                pick(locale, "Usar modo global", "Use global mode"),
            )
        }
    }

    pub(super) fn mode_choices(&self, cx: &mut Context<Execution>) -> Div {
        let (locale, theme, scope) = (self.locale, self.theme, self.scope);
        let (lock_notice, inherited_notice, inherit_label) = self.mode_inheritance_labels();
        let purpose = pick(locale, "O agente principal coordena. Os subagentes executam as tarefas delegadas.", "The principal agent coordinates. Subagents carry out delegated tasks.");
        let heading = div().flex().flex_wrap().gap(px(8.)).items_center()
            .child(kit::icon("Network", theme.icon.md, theme.muted))
            .child(div().font_weight(FontWeight::MEDIUM).child(pick(locale, "Onde os agentes trabalham", "Where agents work")))
            .child(ui::info_hint("execution-mode-hint", purpose, theme))
            .when(self.requires_isolation(), |row| row.child(ui::note(lock_notice, theme)))
            .when(scope != GLOBAL && self.own()["mode"].is_null() && !self.requires_isolation(), |row| {
                row.child(ui::note(inherited_notice, theme))
            })
            .when(scope != GLOBAL && !self.own()["mode"].is_null(), |row| {
                row.child(div().flex_1()).child(ui::icon_action(
                    "execution-inherit-mode",
                    IconButtonLabel { name: "Undo2", label: inherit_label, is_disabled: self.is_saving, theme },
                    cx.listener(move |view, _, window, cx| {
                        view.save_settings(scope, Change::Field("mode", None), window, cx);
                    })))
            });
        div().flex().flex_col().gap(px(10.))
            .child(heading)
            .child(div().flex().flex_wrap().gap(px(10.)).children(MODES.map(|mode| self.mode_card(mode, cx))))
    }

    fn placement_summary(&self, mode: &str) -> (String, bool) {
        let locale = self.locale;
        let (ready, waiting) = (self.ready_machine_names(), self.waiting_machine_names());
        let is_remote_only = self.settings["effective"]["isolateDelegates"] == true;
        let (summary, needs_attention) = match (mode, ready.is_empty(), waiting.is_empty()) {
            ("isolated", true, true) => (pick(locale, "Ative uma máquina remota para começar.", "Enable a remote machine to start."), true),
            ("isolated", true, false) => (pick(locale, "Nenhuma máquina está pronta para agentes isolados. Confira os cartões.", "No machine is ready for isolated agents. Check the cards."), true),
            ("isolated", false, _) => (pick(locale,
                "Tudo roda em {target}. Sem máquina disponível, a mensagem falha em vez de rodar aqui.",
                "Everything runs on {target}. With no machine available, the message fails instead of running here."), false),
            (_, true, true) if is_remote_only && self.on_request_group().is_some() => (pick(locale,
                "Nada é delegado sozinho: as máquinas ativadas estão Sob demanda.",
                "Nothing is delegated on its own: the enabled machines are On request."), true),
            (_, true, true) if is_remote_only => (pick(locale, "Ative uma máquina remota para delegar.", "Enable a remote machine to delegate."), true),
            (_, true, false) if is_remote_only => (pick(locale, "Nada é delegado ainda. Veja o aviso no cartão.", "Nothing is delegated yet. See the notice on the card."), true),
            (_, true, true) => (pick(locale,
                "O agente principal e os subagentes trabalham neste computador.",
                "The principal agent and subagents work on this computer."), false),
            (_, true, false) => (pick(locale, "Por enquanto tudo roda aqui. Veja o aviso no cartão.", "For now everything runs here. See the notice on the card."), true),
            _ if is_remote_only => (pick(locale,
                "O agente principal fica aqui. Os subagentes rodam só em {target}.",
                "The principal agent stays here. Subagents run only on {target}."), false),
            _ => (pick(locale,
                "O agente principal fica aqui. Os subagentes dividem o trabalho entre este computador e {target}.",
                "The principal agent stays here. Subagents share work between this computer and {target}."), false),
        };
        (summary.replace("{target}", &ready.join(", ")), needs_attention)
    }

    fn remote_placement_chips(&self) -> Vec<PlacementChip> {
        let ready = self.ready_machine_names().into_iter().map(|label| PlacementChip { glyph: "Server", label, is_waiting: false });
        let waiting = self.waiting_machine_names().into_iter().map(|label| PlacementChip { glyph: "TriangleAlert", label, is_waiting: true });
        ready.chain(waiting).collect()
    }

    fn placement_groups(&self, mode: &str) -> Vec<PlacementGroup> {
        let locale = self.locale;
        let this_computer = || PlacementChip { glyph: "AppWindow", label: pick(locale, "Este computador", "This computer").to_owned(), is_waiting: false };
        let mut remote = self.remote_placement_chips();
        if mode == "isolated" {
            let agents = PlacementGroup { role: pick(locale, "Agentes", "Agents"), chips: remote };
            return std::iter::once(agents).chain(self.direct_task_group()).collect();
        }
        if self.settings["effective"]["isolateDelegates"] != true {
            remote.insert(0, this_computer());
        }
        let mut groups = vec![
            PlacementGroup { role: pick(locale, "Principal", "Principal"), chips: vec![this_computer()] },
            PlacementGroup { role: pick(locale, "Subagentes", "Subagents"), chips: remote },
        ];
        groups.extend(self.on_request_group());
        groups.extend(self.direct_task_group());
        groups
    }

    fn on_request_group(&self) -> Option<PlacementGroup> {
        let enabled = self.settings["effective"]["remoteTargets"].as_array();
        let chips: Vec<PlacementChip> = self.settings["machines"].as_array().into_iter().flatten()
            .filter(|machine| machine["kind"] != "virtual")
            .filter(|machine| enabled.is_some_and(|targets| targets.contains(&machine["id"])))
            .filter(|machine| assignment::is_on_request(self.settings, &machine["id"]))
            .map(|machine| {
                let is_waiting = ssh_access::is_offline(machine)
                    || (machine["kind"] == "ssh" && ssh_access::lacks_remote_permission(self.settings));
                PlacementChip {
                    glyph: if is_waiting { "TriangleAlert" } else { "Target" },
                    label: cards::display_machine_name(machine, self.locale),
                    is_waiting,
                }
            })
            .collect();
        (!chips.is_empty()).then(|| PlacementGroup { role: pick(self.locale, "Sob demanda", "On request"), chips })
    }

    fn direct_task_group(&self) -> Option<PlacementGroup> {
        let effective = &self.settings["effective"];
        let is_permitted = !ssh_access::lacks_remote_permission(self.settings);
        let chips: Vec<PlacementChip> = self.settings["machines"].as_array().into_iter().flatten()
            .filter(|machine| machine["kind"] == "ssh")
            .filter(|machine| effective["remoteTargets"].as_array().is_some_and(|targets| targets.contains(&machine["id"])))
            .filter(|machine| !assignment::is_on_request(self.settings, &machine["id"]))
            .map(|machine| {
                let is_waiting = !is_permitted || ssh_access::is_offline(machine);
                PlacementChip {
                    glyph: if is_waiting { "TriangleAlert" } else { "SquareTerminal" },
                    label: cards::display_machine_name(machine, self.locale),
                    is_waiting,
                }
            })
            .collect();
        (!chips.is_empty()).then(|| PlacementGroup { role: pick(self.locale, "Tarefa direta", "Direct task"), chips })
    }

    fn placement_chip(&self, chip: PlacementChip) -> AnyElement {
        let theme = self.theme;
        if !chip.is_waiting {
            return ui::icon_badge(chip.glyph, chip.label, theme.muted, theme).into_any_element();
        }
        let reason = pick(self.locale, "Ativada, mas ainda não recebe tarefas.", "Enabled, but receives no tasks yet.");
        div().id(SharedString::from(format!("execution-waiting-{}", chip.label))).tooltip(ui::wrapped_tooltip(reason, theme))
            .child(ui::icon_badge(chip.glyph, chip.label, theme.warning, theme)).into_any_element()
    }

    fn placement_row(&self, mode: &str) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let groups = self.placement_groups(mode).into_iter().map(|group| {
            let no_machine = group.chips.is_empty().then(|| {
                ui::icon_badge("CircleDashed", pick(locale, "Nenhuma máquina", "No machine"), theme.warning, theme)
            });
            let chips = group.chips.into_iter().map(|chip| self.placement_chip(chip)).collect::<Vec<_>>();
            div().flex().flex_wrap().items_center().gap(px(6.))
                .child(ui::note(group.role, theme)).children(chips).children(no_machine)
        });
        div().flex().flex_wrap().items_center().gap_x(px(16.)).gap_y(px(6.)).children(groups)
    }

    fn mode_source_note(&self, mode: &str) -> &'static str {
        let locale = self.locale;
        if self.scope != PROJECT && self.settings[PROJECT]["mode"] == mode {
            pick(locale, "Modo definido no projeto", "Mode set by project")
        } else if self.scope == GLOBAL && self.settings["ignoresSpaceRules"] != true && self.settings[SPACE]["mode"] == mode {
            pick(locale, "Modo definido no espaço", "Mode set by space")
        } else {
            pick(locale, "Modo definido por uma regra anterior", "Mode set by an earlier rule")
        }
    }

    pub(super) fn next_message(&self) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let mode = if self.settings["effective"]["mode"] == "isolated" { "isolated" } else { "auto" };
        let title = pick(locale, "Próxima mensagem em {project}", "Next message in {project}").replace("{project}", self.project);
        let (summary, needs_attention) = self.placement_summary(mode);
        let differs = self.selected_mode() != mode;
        let accent = if needs_attention { theme.warning } else { theme.info };
        let heading = div().flex().items_center().gap(px(8.))
            .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(title))
            .child(ui::badge(mode_name(mode, locale), if differs { theme.warning } else { theme.info }, theme))
            .when(!needs_attention, |row| row.child(ui::info_hint("execution-next-hint", summary.clone(), theme)));
        div().flex().gap(px(10.)).items_start().px(px(2.))
            .child(kit::icon(if needs_attention { "TriangleAlert" } else { "Send" }, theme.icon.md, accent))
            .child(div().flex_1().min_w_0().flex().flex_col().gap(px(6.))
                .child(heading)
                .when(differs, |column| column.child(ui::note(self.mode_source_note(mode), theme).text_color(theme.warning)))
                .child(self.placement_row(mode))
                .when(needs_attention && self.has_remote_machines(), |column| column.child(ui::note(summary, theme).text_color(theme.warning))))
    }
}
