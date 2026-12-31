use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, Icon, Selectable as _, Side, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::sync::Arc;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::design::theme::Theme;
use crate::shell::scope_choices::applies_to_label;

use super::accounts::{AccountsProblem, GitHubAccount, GitHubChoice, Permission};
use super::settings::{EffectiveChoice, GitHubSettings, ScopeKind};

const CARD_AVATAR_SIZE: Pixels = px(36.);
const MENU_AVATAR_SIZE: Pixels = px(28.);
const CARD_HEIGHT: Pixels = px(56.);
const STATUS_DOT_SIZE: Pixels = px(6.);
const PERMISSIONS: [Permission; 3] = [Permission::Https, Permission::Sessions, Permission::ShareToken];

#[derive(Clone)]
enum ChoiceMark {
    Avatar(Arc<Image>),
    Initial(SharedString),
    Glyph(&'static str),
}

#[derive(Clone)]
struct ChoiceSummary {
    mark: ChoiceMark,
    title: SharedString,
    detail: Option<SharedString>,
}

impl ChoiceSummary {
    fn render(&self, mark_size: Pixels, theme: &Theme) -> Div {
        div().flex_1().min_w_0().flex().items_center().gap(px(10.))
            .child(self.render_mark(mark_size, theme))
            .child(div().min_w_0().flex_1().flex().flex_col().items_start()
                .child(div().max_w_full().truncate().text_size(theme.text_base.size).line_height(theme.text_base.line)
                    .font_weight(FontWeight::MEDIUM).text_color(theme.fg).child(self.title.clone()))
                .children(self.detail.clone().map(|detail| caption(detail, theme).max_w_full().truncate())))
    }

    fn render_mark(&self, size: Pixels, theme: &Theme) -> Div {
        let circle = div().size(size).flex_shrink_0().flex().items_center().justify_center().rounded_full().bg(theme.active);
        match &self.mark {
            ChoiceMark::Avatar(avatar) => circle.child(img(avatar.clone()).size(size).rounded_full()),
            ChoiceMark::Initial(initial) => circle.text_size(theme.text_base.size).font_weight(FontWeight::MEDIUM)
                .text_color(theme.fg).child(initial.clone()),
            ChoiceMark::Glyph(name) => circle.child(kit::icon(name, theme.icon.md, theme.muted)),
        }
    }
}

fn caption(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text.into())
}

fn section_title(text: &'static str, theme: &Theme) -> Div {
    div().text_size(theme.text_base.size).line_height(theme.text_base.line).font_weight(FontWeight::SEMIBOLD).text_color(theme.fg).child(text)
}

fn choice_title(choice: &GitHubChoice, locale: &str) -> SharedString {
    match choice {
        GitHubChoice::System => pick(locale, "Usar configuração do sistema", "Use system settings").into(),
        GitHubChoice::Disabled => pick(locale, "Desativar pull requests no painel Git", "Disable pull requests in the Git panel").into(),
        GitHubChoice::Account(account) => format!("@{}", account.login).into(),
    }
}

struct PermissionText {
    id: &'static str,
    icon: &'static str,
    title: &'static str,
    description: &'static str,
}

fn permission_text(permission: Permission, is_granted: bool, locale: &str) -> PermissionText {
    match permission {
        Permission::Https => PermissionText {
            id: "github-https",
            icon: "ArrowDownUp",
            title: pick(locale, "Git via HTTPS", "Git over HTTPS"),
            description: pick(locale, "Usar esta conta para enviar e baixar alterações no github.com. SSH mantém as chaves do computador.",
                "Use this account to push and pull on github.com. SSH keeps the computer's keys."),
        },
        Permission::Sessions => PermissionText {
            id: "github-sessions",
            icon: "SquareTerminal",
            title: pick(locale, "Agentes e terminais locais", "Local agents and terminals"),
            description: pick(locale, "Aplicar estas configurações do Git às novas sessões.", "Apply these Git settings to new sessions."),
        },
        Permission::ShareToken => PermissionText {
            id: "github-token",
            icon: "Lock",
            title: pick(locale, "Compartilhar o token do GitHub", "Share the GitHub token"),
            description: match is_granted {
                true => pick(locale, "Novos processos poderão ler GH_TOKEN. Use apenas em projetos confiáveis.",
                    "New processes can read GH_TOKEN. Use only in projects you trust."),
                false => pick(locale, "Novas sessões e os programas que elas abrirem terão acesso.",
                    "New sessions and the programs they open get access."),
            },
        },
    }
}

struct AccountState<'a> {
    account: &'a GitHubAccount,
    is_locked: bool,
}

impl GitHubSettings {
    fn account_summary(&self, login: &str) -> ChoiceSummary {
        let handle = format!("@{login}");
        let initial = login.chars().next().unwrap_or_default().to_uppercase().to_string();
        let Some(profile) = self.profiles.get(login) else {
            return ChoiceSummary { mark: ChoiceMark::Initial(initial.into()), title: handle.into(), detail: None };
        };
        let mark = profile.avatar.clone().map_or(ChoiceMark::Initial(initial.into()), ChoiceMark::Avatar);
        ChoiceSummary { mark, title: profile.author.name.clone().into(), detail: Some(handle.into()) }
    }

    fn choice_summary(&self, choice: &GitHubChoice) -> ChoiceSummary {
        let glyph = match choice {
            GitHubChoice::Account(account) => return self.account_summary(&account.login),
            GitHubChoice::System => "Settings",
            GitHubChoice::Disabled => "Minus",
        };
        ChoiceSummary { mark: ChoiceMark::Glyph(glyph), title: choice_title(choice, self.locale()), detail: None }
    }

    fn inherited_summary(&self) -> Option<ChoiceSummary> {
        let space = self.space_draft()?;
        Some(ChoiceSummary {
            mark: ChoiceMark::Glyph("Layers"),
            title: pick(self.locale(), "Herdar de {space}", "Inherit from {space}").replace("{space}", &space.scope.name).into(),
            detail: Some(choice_title(space.choice.as_ref().unwrap_or(&GitHubChoice::System), self.locale())),
        })
    }

    fn scope_select(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale();
        let choices = self.drafts.iter().map(|draft| {
            let (kind, name) = (draft.scope.kind, draft.scope.name.clone());
            match kind {
                ScopeKind::Space => ScopeChoice::space(kind, name, locale),
                ScopeKind::Repository => ScopeChoice::repository(kind, name, locale),
            }
        }).collect();
        let settings = cx.weak_entity();
        ScopeSelect::new("github-scope", applies_to_label(locale), choices, Some(self.drafts[self.active].scope.kind))
            .render_filling_width(theme, move |kind, _, cx| {
                let _ = settings.update(cx, |settings, cx| settings.show_scope(kind, cx));
            })
    }

    pub(super) fn is_unavailable(&self, choice: &GitHubChoice) -> bool {
        self.accounts_problem.is_none() && matches!(choice, GitHubChoice::Account(account) if !self.accounts.contains(&account.login))
    }

    fn connection_status(&self, effective: &EffectiveChoice, theme: &Theme) -> Option<Div> {
        if !matches!(effective.choice, GitHubChoice::Account(_)) && !effective.is_inherited {
            return None;
        }
        let locale = self.locale();
        let (color, label) = match (self.is_unavailable(effective.choice), effective.is_inherited) {
            _ if self.accounts_problem.is_some() => (theme.warning, pick(locale, "Não verificada", "Not checked")),
            (true, _) => (theme.warning, pick(locale, "Indisponível", "Unavailable")),
            (false, true) => (theme.success, pick(locale, "Herdada", "Inherited")),
            (false, false) => (theme.success, pick(locale, "Conectada", "Connected")),
        };
        Some(div().flex_shrink_0().flex().items_center().gap(px(6.))
            .child(div().size(STATUS_DOT_SIZE).rounded_full().bg(color))
            .child(caption(label, theme)))
    }

    fn account_card(&self, effective: &EffectiveChoice, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div().w_full().min_w_0().flex().items_center()
            .rounded(theme.radius_xl).border_1().border_color(theme.line).bg(theme.raised)
            .child(div().flex_1().min_w_0().child(self.account_picker(effective, theme, cx)))
            .when(matches!(effective.choice, GitHubChoice::Account(_)), |card| {
                let label = pick(self.locale(), "Autor dos commits e permissões", "Commit author and permissions");
                card.child(div().h(theme.control.sm).w_px().bg(theme.line))
                    .child(div().px(px(8.)).flex_shrink_0().child(
                        Button::new("github-account-details").ghost().size(theme.control.md)
                            .icon(Icon::default().path(kit::icon_path("Settings")))
                            .accessibility_label(label).tooltip(label)
                            .selected(self.is_account_expanded).toggled(self.is_account_expanded)
                            .disabled(self.is_busy())
                            .on_click(cx.listener(|settings, _, _, cx| settings.toggle_account_details(cx)))))
            })
    }

    fn account_picker(&self, effective: &EffectiveChoice, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let summary = self.choice_summary(effective.choice);
        let label = pick(self.locale(), "Conta do GitHub", "GitHub account");
        let card = div().w_full().min_w_0().flex().items_center().gap(px(10.))
            .child(summary.render(CARD_AVATAR_SIZE, theme))
            .children(self.connection_status(effective, theme))
            .child(kit::icon("ChevronDown", theme.icon.sm, theme.muted));
        Button::new("github-account").ghost().w_full().min_w_0().h(CARD_HEIGHT).px(px(12.))
            .rounded(theme.radius_xl)
            .disabled(self.is_busy())
            .accessibility_label(format!("{label}: {}", summary.detail.as_ref().unwrap_or(&summary.title)))
            .child(card)
            .dropdown_menu(self.choice_menu(theme, cx))
    }

    fn choice_menu(&self, theme: &Theme, cx: &mut Context<Self>) -> impl Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static + use<> {
        let accounts = self.accounts.iter()
            .map(|login| (self.account_summary(login), Some(GitHubChoice::Account(GitHubAccount::connected(login))))).collect();
        let general = [GitHubChoice::System, GitHubChoice::Disabled].into_iter()
            .map(|choice| (self.choice_summary(&choice), Some(choice))).collect();
        let is_repository = self.drafts[self.active].scope.kind == ScopeKind::Repository;
        let inherited = self.inherited_summary().filter(|_| is_repository).map(|summary| (summary, None)).into_iter().collect();
        let groups: [Vec<(ChoiceSummary, Option<GitHubChoice>)>; 3] = [inherited, accounts, general];
        let selected = self.drafts[self.active].choice.clone();
        let is_current = move |choice: &Option<GitHubChoice>| match (choice, &selected) {
            (Some(GitHubChoice::Account(option)), Some(GitHubChoice::Account(current))) => option.login == current.login,
            (choice, selected) => choice == selected,
        };
        let width = theme.control.md * super::DIALOG_WIDTH_IN_CONTROLS - super::DIALOG_PADDING * 2.;
        let settings = cx.weak_entity();
        move |menu, _, _| {
            let mut menu = menu.min_w(width).max_w(width).check_side(Side::Right);
            for (index, group) in groups.iter().filter(|group| !group.is_empty()).enumerate() {
                if index > 0 { menu = menu.separator(); }
                for (summary, choice) in group {
                    menu = menu.item(choice_item(summary.clone(), choice.clone(), is_current(choice), settings.clone()));
                }
            }
            menu
        }
    }

    fn scope_description(&self, effective: &EffectiveChoice, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale();
        let scope = &self.drafts[self.active].scope;
        let space = self.space_draft().map_or("", |draft| draft.scope.name.as_str());
        let text = match (scope.kind, effective.is_inherited) {
            (ScopeKind::Space, _) => pick(locale, "Padrão para os repositórios do espaço {space}.", "Default for the repositories in the {space} space."),
            (ScopeKind::Repository, true) if space.is_empty() => return div(),
            (ScopeKind::Repository, true) => pick(locale, "Este repositório segue o espaço {space}.", "This repository follows the {space} space."),
            (ScopeKind::Repository, false) => pick(locale, "Esta escolha vale apenas para {repository}.", "This choice applies only to {repository}."),
        };
        div().flex().flex_wrap().items_center().justify_between().gap(px(8.))
            .child(caption(text.replace("{space}", space).replace("{repository}", &scope.name), theme))
            .when(effective.is_inherited, |row| row.child(
                Button::new("github-edit-space").link().small().label(pick(locale, "Editar no espaço", "Edit in the space"))
                    .on_click(cx.listener(|settings, _, _, cx| settings.show_scope(ScopeKind::Space, cx)))))
    }

    fn reconnect_notice(&self, choice: &GitHubChoice, theme: &Theme) -> Option<Div> {
        let GitHubChoice::Account(account) = choice else { return None };
        if !self.is_unavailable(choice) { return None; }
        let text = pick(self.locale(), "Reconecte @{login} em “Conectar outra conta”. Até lá, as operações do GitHub ficam bloqueadas.",
            "Reconnect @{login} with “Connect another account”. Until then, GitHub operations stay blocked.");
        Some(caption(text.replace("{login}", &account.login), theme).text_color(theme.warning))
    }

    fn accounts_problem_notice(&self, theme: &Theme) -> Option<Div> {
        let text = match self.accounts_problem? {
            AccountsProblem::Outdated => pick(self.locale(), "Atualize o GitHub CLI (gh) para listar as contas deste computador.",
                "Update the GitHub CLI (gh) to list the accounts on this computer."),
            AccountsProblem::Unreachable => pick(self.locale(), "Não foi possível verificar as contas no GitHub. Confira a conexão e abra esta janela de novo.",
                "Could not check the accounts with GitHub. Check the connection and open this window again."),
        };
        Some(caption(text, theme).text_color(theme.warning))
    }

    fn author_section(&self, account: &GitHubAccount, effective: &EffectiveChoice, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.locale();
        let has_author = self.has_typed_author(cx);
        let toggle_label = match has_author {
            true => pick(locale, "Usar Git local", "Use local Git"),
            false => pick(locale, "Usar dados da conta", "Use account details"),
        };
        let is_locked = effective.is_inherited || self.is_busy();
        let can_toggle = !is_locked && (has_author || self.profiles.contains_key(&account.login));
        let toggled = account.clone();
        let field = |label: &'static str, input: &Entity<InputState>| {
            div().flex_1().min_w(px(160.)).flex().flex_col().gap(px(4.)).child(caption(label, theme))
                .child(Input::new(input).disabled(is_locked))
        };
        div().flex().flex_col().gap(px(8.))
            .child(div().min_h(theme.control.xs).flex().items_center().justify_between()
                .child(section_title(pick(locale, "Autor dos commits", "Commit author"), theme))
                .when(can_toggle, |header| header.child(Button::new("github-author-toggle").link().small().label(toggle_label)
                    .on_click(cx.listener(move |settings, _, window, cx| settings.toggle_author(&toggled, window, cx))))))
            .child(div().flex().flex_wrap().gap(px(10.))
                .child(field(pick(locale, "Nome", "Name"), &effective.draft.name))
                .child(field(pick(locale, "E-mail", "Email"), &effective.draft.email)))
    }

    fn permission_row(
        &self,
        permission: Permission,
        AccountState { account, is_locked }: AccountState<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_granted = account.allows(permission);
        let text = permission_text(permission, is_granted, self.locale());
        let is_warning = permission == Permission::ShareToken && is_granted;
        div().flex().items_center().gap(px(12.)).py(px(8.))
            .child(kit::icon(text.icon, theme.icon.md, if is_warning { theme.warning } else { theme.muted }))
            .child(div().flex_1().min_w_0().flex().flex_col()
                .child(div().text_size(theme.text_base.size).line_height(theme.text_base.line).font_weight(FontWeight::MEDIUM).child(text.title))
                .child(caption(text.description, theme).when(is_warning, |description| description.text_color(theme.warning))))
            .child(Switch::new(text.id).checked(is_granted).disabled(is_locked).accessibility_label(text.title)
                .on_click(cx.listener(move |settings, checked: &bool, _, cx| settings.set_permission(permission, *checked, cx))))
    }

    fn permissions_section(&self, account: &GitHubAccount, is_locked: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let rows = PERMISSIONS.into_iter()
            .filter(|permission| *permission != Permission::ShareToken || account.sessions)
            .enumerate()
            .map(|(index, permission)| self.permission_row(permission, AccountState { account, is_locked }, theme, cx)
                .when(index > 0, |row| row.border_t_1().border_color(theme.line_subtle)));
        div().flex().flex_col().pt(px(12.)).border_t_1().border_color(theme.line)
            .child(section_title(pick(self.locale(), "Permissões", "Permissions"), theme))
            .children(rows)
    }

    fn settings_body(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let effective = self.effective_choice();
        let locale = self.locale();
        let body = div().flex().flex_col().gap(px(14.)).pt(px(8.))
            .when(self.drafts.len() > 1, |body| body.child(self.scope_select(theme, cx)))
            .child(div().flex().flex_col().gap(px(6.))
                .child(self.account_card(&effective, theme, cx))
                .child(self.scope_description(&effective, theme, cx))
                .children(self.accounts_problem_notice(theme))
                .children(self.reconnect_notice(effective.choice, theme)));
        match effective.choice {
            GitHubChoice::Account(account) => body.when(self.is_account_expanded, |body| body
                .child(self.author_section(account, &effective, theme, cx))
                .child(self.permissions_section(account, effective.is_inherited || self.is_busy(), theme, cx))),
            GitHubChoice::System => body.child(caption(pick(locale,
                "O Git e o GitHub CLI usam as contas e a autoria configuradas neste computador.",
                "Git and the GitHub CLI use the accounts and author set up on this computer."), theme)),
            GitHubChoice::Disabled => body.child(caption(pick(locale,
                "O painel Git oculta pull requests e verificações. Commits e sincronização continuam usando o Git local.",
                "The Git panel hides pull requests and checks. Commits and sync keep using local Git."), theme)),
        }
    }
}

fn choice_item(summary: ChoiceSummary, choice: Option<GitHubChoice>, is_current: bool, settings: WeakEntity<GitHubSettings>) -> PopupMenuItem {
    let label = summary.detail.as_ref().map_or(summary.title.clone(), |detail| format!("{} {detail}", summary.title).into());
    PopupMenuItem::element(move |_, cx| summary.render(MENU_AVATAR_SIZE, Theme::global(cx)).py(px(6.)))
        .accessibility_label(label)
        .checked(is_current)
        .on_click(move |_, window, cx| {
            if is_current { return; }
            let _ = settings.update(cx, |settings, cx| settings.select(choice.clone(), window, cx));
        })
}

impl Render for GitHubSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        div().flex().flex_col().gap(px(12.)).text_size(theme.text_base.size).text_color(theme.fg)
            .map(|panel| match (self.is_loaded, &self.error) {
                (true, _) => panel.child(self.settings_body(&theme, cx)),
                (false, None) => panel.child(caption(pick(self.locale(), "Carregando…", "Loading…"), &theme)),
                (false, Some(_)) => panel,
            })
            .children(self.error.clone().map(|error| div().text_size(theme.text_sm.size).text_color(theme.error).child(error)))
    }
}
