use crate::screens::settings::ui::SelectOptions;
use super::groups::{machine_column, machine_group, setting_label, setting_row, setting_rows, titled_group};
use super::*;

pub(super) const MIB_PER_GIB: u64 = 1024;
const INHERIT: &str = "";

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Field {
    Target,
    IsolateDelegates,
    Live,
    Cpu,
    Memory,
    Disk,
    Internet,
    Lan,
    Credentials,
}

const LIMIT_COLUMNS: [[Field; 3]; 2] = [
    [Field::Cpu, Field::Memory, Field::Disk],
    [Field::Internet, Field::Lan, Field::Credentials],
];

impl Field {
    fn key(self) -> &'static str {
        match self {
            Self::IsolateDelegates => "isolateDelegates",
            Self::Target => "target",
            Self::Live => "live",
            Self::Cpu => "cpu",
            Self::Memory => "memoryMiB",
            Self::Disk => "diskGiB",
            Self::Internet => "internet",
            Self::Lan => "lan",
            Self::Credentials => "credentials",
        }
    }

    fn label(self, locale: &str) -> (&'static str, &'static str) {
        match self {
            Self::IsolateDelegates => ("Split", pick(locale, "Subagentes", "Subagents")),
            Self::Target => ("Locate", pick(locale, "Abre em", "Opens on")),
            Self::Live => ("Eye", pick(locale, "Visualização ao vivo", "Live view")),
            Self::Cpu => ("Gauge", pick(locale, "CPU", "CPU")),
            Self::Memory => ("Layers", pick(locale, "Memória", "Memory")),
            Self::Disk => ("Database", pick(locale, "Disco temporário", "Temporary disk")),
            Self::Internet => ("Globe", pick(locale, "Internet", "Internet")),
            Self::Lan => ("Network", pick(locale, "Rede local", "Local network")),
            Self::Credentials => ("Lock", pick(locale, "Credenciais", "Credentials")),
        }
    }

    fn default_setting(self) -> Value {
        match self {
            Self::Target => json!("auto"),
            Self::Cpu | Self::Memory | Self::Disk => Value::Null,
            Self::Live | Self::Internet => json!(true),
            Self::IsolateDelegates | Self::Lan | Self::Credentials => json!(false),
        }
    }

    fn offered_settings(self, settings: &Value) -> Vec<Value> {
        match self {
            Self::Target => ["auto", "local"].into_iter().map(Value::from)
                .chain(settings["machines"].as_array().into_iter().flatten().map(|machine| machine["id"].clone()))
                .collect(),
            Self::Cpu => [1, 2, 4, 6, 8, 12, 16, 24, 32].map(Value::from).to_vec(),
            Self::Memory => [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536].map(Value::from).to_vec(),
            Self::Disk => [1, 5, 10, 20, 50, 100, 200, 512].map(Value::from).to_vec(),
            _ => vec![json!(true), json!(false)],
        }
    }

    fn parse(self, key: &str) -> Option<Value> {
        match key {
            INHERIT => None,
            _ if self == Self::Target => Some(json!(key)),
            _ => serde_json::from_str(key).ok(),
        }
    }

    pub(super) fn describe(self, setting: &Value, page: &ExecutionPage) -> String {
        let locale = page.locale;
        let number = setting.as_u64().unwrap_or_default();
        match self {
            Self::Cpu | Self::Memory | Self::Disk if setting.is_null() => pick(locale, "Sem limite", "Unlimited").to_owned(),
            Self::Cpu => number.to_string(),
            Self::Memory if number.is_multiple_of(MIB_PER_GIB) => format!("{} GiB", number / MIB_PER_GIB),
            Self::Memory => format!("{number} MiB"),
            Self::Disk => format!("{number} GiB"),
            Self::Target if setting == "auto" => pick(locale, "Automático", "Automatic").to_owned(),
            Self::Target if setting == "local" => pick(locale, "Este computador", "This computer").to_owned(),
            Self::Target => page.settings["machines"].as_array().into_iter().flatten()
                .find(|machine| machine["id"] == *setting)
                .map(|machine| super::cards::display_machine_name(machine, locale))
                .or_else(|| setting.as_str().map(str::to_owned))
                .unwrap_or_default(),
            Self::IsolateDelegates if setting == true => pick(locale, "Somente remotos", "Remote only").to_owned(),
            Self::IsolateDelegates => pick(locale, "Distribuir", "Distribute").to_owned(),
            _ if setting == true => pick(locale, "Permitido", "Allowed").to_owned(),
            _ => pick(locale, "Bloqueado", "Blocked").to_owned(),
        }
    }
}

fn option_key(setting: &Value) -> String {
    setting.as_str().map_or_else(|| setting.to_string(), str::to_owned)
}

pub(super) fn browser_settings(settings: &Value) -> Value {
    let mut browser = settings.clone();
    let Some(machines) = browser["machines"].as_array_mut() else { return browser };
    machines.retain(|machine| machine["kind"] != "virtual");
    for scope in [GLOBAL, SPACE, PROJECT, "effective"] {
        let Some(target) = settings[scope]["target"].as_str() else { continue };
        if settings["machines"].as_array().into_iter().flatten()
            .any(|machine| machine["kind"] == "virtual" && machine["id"] == target)
        {
            browser[scope]["target"] = json!("local");
        }
    }
    browser
}

impl ExecutionPage<'_> {
    fn enabled_machine_names(&self, should_be_ready: bool) -> Vec<String> {
        let ready = self.settings["readyTargets"].as_array();
        self.settings["effective"]["remoteTargets"].as_array().into_iter().flatten()
            .filter(|target| self.settings["machines"].as_array().into_iter().flatten()
                .any(|machine| machine["kind"] != "virtual" && &machine["id"] == *target))
            .filter(|target| !super::assignment::is_on_request(self.settings, target))
            .filter(|target| ready.is_none_or(|ready| ready.contains(target)) == should_be_ready)
            .filter(|target| should_be_ready || !self.is_direct_only(target))
            .map(|target| Field::Target.describe(target, self)).collect()
    }

    fn is_direct_only(&self, target: &Value) -> bool {
        self.settings["machines"].as_array().into_iter().flatten()
            .find(|machine| &machine["id"] == target)
            .is_some_and(|machine| ssh_access::is_isolation_optional(self.settings, machine) && !ssh_access::is_offline(machine))
    }

    pub(super) fn has_remote_machines(&self) -> bool {
        self.settings["machines"].as_array().into_iter().flatten().any(|machine| machine["kind"] != "virtual")
    }

    pub(super) fn ready_machine_names(&self) -> Vec<String> {
        self.enabled_machine_names(true)
    }

    pub(super) fn waiting_machine_names(&self) -> Vec<String> {
        self.enabled_machine_names(false)
    }

    pub(super) fn all_bots_isolated(&self) -> bool {
        self.selected_mode() == "isolated" || (self.selected_mode() == "auto" &&
            (self.own()["isolateDelegates"] == true || self.inherited("isolateDelegates") == Some(&Value::Bool(true))))
    }

    fn field_hint(&self, field: Field) -> &'static str {
        let locale = self.locale;
        match field {
            Field::IsolateDelegates => pick(locale, "Divida as tarefas com este computador ou mande todas para as máquinas remotas.",
                "Share tasks with this computer or send them all to remote machines."),
            Field::Target => pick(locale, "Vale só para os subagentes que rodam neste computador.", "Applies only to subagents running on this computer."),
            Field::Live => pick(locale, "Mostra a página que um subagente abriu, para você acompanhar ou assumir o controle.", "Shows the page a subagent opened so you can follow along or take control."),
            Field::Credentials => pick(locale, "A tarefa usa a conta do agente configurada na máquina. Máquinas SSH exigem esta permissão.", "The task uses the agent account set up on the machine. SSH machines require this permission."),
            Field::Lan => pick(locale, "Acesso a serviços na rede da máquina remota.", "Access to services on the remote machine’s network."),
            Field::Internet => pick(locale, "Acesso a sites e APIs externas.", "Access to websites and external APIs."),
            _ => "",
        }
    }

    pub(super) fn inherited_label(&self, field: Field) -> String {
        let key = field.key();
        let inherited = self.inherited(key).cloned().unwrap_or_else(|| field.default_setting());
        let label = field.describe(&inherited, self);
        if inherited.is_null() {
            return label;
        }
        let source = if self.scope == GLOBAL {
            pick(self.locale, "padrão", "default")
        } else if self.inherits_from_space(key) {
            pick(self.locale, "Espaço", "Space")
        } else {
            pick(self.locale, "Global", "Global")
        };
        format!("{label} ({source})")
    }

    fn field_select(&self, field: Field, cx: &mut Context<Execution>) -> impl IntoElement + use<> {
        let (scope, key) = (self.scope, field.key());
        let own = self.own().get(key);
        let label = self.inherited_label(field);
        let mut offered = field.offered_settings(self.settings);
        if field == Field::IsolateDelegates {
            if self.inherited(key) == Some(&Value::Bool(true)) {
                offered.retain(|option| option == true);
            }
        } else if let Some(limit) = self.inherited(key) {
            offered.retain(|option| !exceeds_limit(option, limit));
        }
        if let Some(own) = own.filter(|own| !offered.contains(own)) {
            offered.push(own.clone());
        }
        let options = std::iter::once((SharedString::from(INHERIT), SharedString::from(label)))
            .chain(offered.iter().map(|setting| (option_key(setting).into(), field.describe(setting, self).into())))
            .collect();
        let selected = own.map(option_key).unwrap_or_default();
        let on_pick = ui::pick_handler(move |view: &mut Execution, selection: SharedString, window, cx| {
            view.save_settings(scope, Change::Field(key, field.parse(&selection)), window, cx);
        });
        ui::select(SelectOptions { id: key, options, selected_key: &selected, is_disabled: self.is_saving }, on_pick, cx)
    }

    fn field_row(&self, field: Field, cx: &mut Context<Execution>) -> Div {
        let (theme, locale, key) = (self.theme, self.locale, field.key());
        let (icon, title) = field.label(self.locale);
        let hint = self.field_hint(field);
        let setting = self.own().get(key).or_else(|| self.inherited(key)).cloned().unwrap_or_else(|| field.default_setting());
        let effective = &self.settings["effective"][key];
        let is_locked = self.inherited(key).is_some_and(|limit| {
            if field == Field::IsolateDelegates { limit == true }
            else { exceeds_limit(&setting, limit) || limit == false }
        });
        let label = setting_label(icon, title, theme)
            .when(!hint.is_empty(), |label| label.child(ui::info_hint(SharedString::from(format!("execution-hint-{key}")), hint, theme)));
        let mut row = setting_row(theme).child(label);
        if is_locked {
            row = row.child(kit::icon("Lock", theme.icon.sm, theme.warning));
        }
        if !effective.is_null() && effective != &setting {
            let text = pick(locale, "Em uso · {value}", "In use · {value}").replace("{value}", &field.describe(effective, self));
            row = row.child(ui::badge(text, theme.warning, theme));
        }
        if is_locked && self.own()[key].is_null() {
            let reason = if self.inherits_from_space(key) {
                pick(locale, "Bloqueado no Espaço", "Blocked by Space")
            } else {
                pick(locale, "Bloqueado no Global", "Blocked by Global")
            };
            return row.child(ui::note(reason, theme));
        }
        row.child(self.field_select(field, cx))
    }

    pub(super) fn can_choose_browser_machine(&self) -> bool {
        let has_machines = self.settings["machines"].as_array().is_some_and(|machines| !machines.is_empty());
        let target = self.own().get("target").or_else(|| self.inherited("target"));
        has_machines || target.is_some_and(|target| target != "auto" && target != "local")
    }

    pub(super) fn execution_fields(&self, has_active_machine: bool) -> Vec<Field> {
        let mut fields = Vec::new();
        if self.selected_mode() == "auto" && (has_active_machine || self.all_bots_isolated()) {
            fields.push(Field::IsolateDelegates);
        }
        if !self.all_bots_isolated() && self.can_choose_browser_machine() {
            fields.push(Field::Target);
        }
        fields.push(Field::Live);
        fields
    }

    fn scope_field_rows(&self, has_active_machine: bool, is_offered: impl Fn(Field) -> bool, cx: &mut Context<Execution>) -> Vec<Div> {
        let settings = browser_settings(self.settings);
        let page = ExecutionPage { settings: &settings, ..*self };
        page.execution_fields(has_active_machine).into_iter().filter(|field| is_offered(*field))
            .map(|field| page.field_row(field, cx)).collect()
    }

    pub(super) fn delegation_row(&self, has_active_machine: bool, cx: &mut Context<Execution>) -> Option<Div> {
        self.scope_field_rows(has_active_machine, |field| field == Field::IsolateDelegates, cx).pop()
    }

    pub(super) fn browser_group(&self, cx: &mut Context<Execution>) -> Div {
        let rows = self.scope_field_rows(false, |field| field != Field::IsolateDelegates, cx);
        titled_group("AppWindow", pick(self.locale, "Navegador", "Browser"), self.theme).child(setting_rows(rows, self.theme))
    }

    pub(super) fn limits(&self, is_open: bool, cx: &mut Context<Execution>) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let title = pick(locale, "Limites por tarefa", "Task limits");
        let hint = if self.scope == PROJECT && self.settings["ignoresSpaceRules"] != true {
            pick(locale, "O que cada tarefa remota pode usar, dentro dos limites globais e do espaço.", "What each remote task can use within global and space limits.")
        } else if self.scope != GLOBAL {
            pick(locale, "O que cada tarefa remota pode usar, dentro dos limites globais.", "What each remote task can use, within the global limits.")
        } else {
            pick(locale, "O que cada tarefa remota pode usar. Projetos só podem restringir estes limites.", "What each remote task can use. Projects can only tighten these limits.")
        };
        let hover = theme.hover;
        let button = kit::focusable_choice(div().id("execution-limits"), title, is_open, theme)
            .flex().items_center().gap(px(8.)).px(px(12.)).py(px(10.)).cursor_pointer()
            .rounded(theme.radius).hover(move |style| style.bg(hover))
            .child(kit::icon("SlidersHorizontal", theme.icon.md, theme.muted))
            .child(div().flex_1().min_w_0().flex().items_center().gap(px(4.))
                .child(div().min_w_0().font_weight(FontWeight::MEDIUM).child(title))
                .child(ui::info_hint("execution-limits-hint", hint, theme)))
            .child(kit::icon(if is_open { "ChevronUp" } else { "ChevronDown" }, theme.icon.md, theme.muted))
            .on_click(cx.listener(|view, _, _, cx| { view.shows_limits = !view.shows_limits; cx.notify(); }));
        machine_group(theme).child(button).when(is_open, |panel| {
            let columns = LIMIT_COLUMNS.map(|fields| {
                machine_column(theme).children(fields.map(|field| self.field_row(field, cx)))
            });
            panel.child(div().flex().flex_wrap().children(columns))
        })
    }
}

pub(super) fn exceeds_limit(setting: &Value, limit: &Value) -> bool {
    match (setting.as_u64(), limit.as_u64()) {
        (Some(requested), Some(maximum)) => requested > maximum,
        _ => limit == false && setting == true,
    }
}
