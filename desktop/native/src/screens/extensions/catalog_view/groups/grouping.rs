use super::*;

impl ExtensionsScreen {
    pub(in super::super) fn is_checking_installation(&self, entry: &Extension) -> bool {
        if entry.state != State::Checking || !catalog::matches(entry, Filter::All, self.kind_filter, &self.query) {
            return false;
        }
        match entry.kind {
            Kind::Agent => self.is_checking_agents,
            Kind::Tool => ManagedToolKind::of(&entry.id).is_some_and(|tool| self.tool(tool).pending.is_some()),
            _ => false,
        }
    }

    pub(in super::super) fn group_status(&self, kind: Kind, list: &[Extension]) -> (bool, Option<&str>) {
        match kind {
            Kind::Mcp => {
                let includes_suggestions = self.filter != Filter::Installed;
                let is_loading = self.mcp.is_loading() || (includes_suggestions && self.discovery.is_loading());
                let error = self
                    .mcp
                    .registry_error
                    .as_deref()
                    .or_else(|| self.discovery.error.as_deref().filter(|_| includes_suggestions));
                (is_loading, error)
            }
            Kind::Language => (self.language_servers.is_loading(), self.language_servers.error.as_deref()),
            Kind::Skill if self.filter != Filter::Available => (self.skills.is_loading_installed(), self.skills.registry_error.as_deref()),
            Kind::Agent | Kind::Tool if self.filter == Filter::Installed => {
                (list.iter().any(|entry| entry.kind == kind && self.is_checking_installation(entry)), None)
            }
            _ => (false, None),
        }
    }

    pub(in super::super) fn catalog_groups<'a>(&self, list: &'a [Extension]) -> Vec<CatalogGroup<'a>> {
        let shown = catalog::filtered_display_order(list, self.filter, self.kind_filter, &self.query);
        let mut groups = Vec::new();
        for kind in KINDS.into_iter().filter(|kind| self.kind_filter.is_none_or(|selected| selected == *kind)) {
            let entries: Vec<_> = shown.iter().map(|&index| &list[index]).filter(|entry| entry.kind == kind).collect();
            let (is_pending, error) = self.group_status(kind, list);
            let is_loading = entries.is_empty() && is_pending;
            let show_catalog =
                kind == Kind::Skill && self.query.is_empty() && self.kind_filter.is_none() && self.filter != Filter::Installed;
            let show_mcp_actions = kind == Kind::Mcp && self.kind_filter == Some(Kind::Mcp);
            let has_catalog_content = !entries.is_empty() || is_loading || error.is_some();
            if has_catalog_content || show_catalog || show_mcp_actions {
                groups.push(CatalogGroup { kind, entries, is_loading, error: error.map(str::to_owned) });
            }
        }
        groups
    }
}
