use super::*;

impl Palette {
    pub(super) fn ask_projects(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("projectCommands", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let Ok(value) = answer.await else { return };
            let Ok(projects) = serde_json::from_value(value) else { return };
            let _ = this.update(cx, |this, cx| {
                this.projects = projects;
                this.rebuild(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn ask_files(&mut self, cx: &mut Context<Self>) {
        let (scope, text) = match self.read_query() {
            Query::Search(scope, text) => (scope.or(self.only), text.to_owned()),
            _ => return,
        };
        if scope == Some(Scope::Symbols) {
            return self.ask_symbols(text, cx);
        }
        let name = file_query(&text).0.to_owned();
        let files = scope == Some(Scope::Files) || scope.is_none() && (!name.is_empty() || self.files_first);
        let lines = scope.is_none_or(|scope| scope == Scope::Text) && text.chars().count() >= 2;
        if !files {
            self.files.paths = (name.clone(), Vec::new());
        }
        if !lines {
            self.files.text = (text.clone(), Vec::new());
        }
        let wanted = [files.then(|| ("fileSearch", name)), lines.then(|| ("searchText", text))];
        self.schedule_searches(wanted, cx);
    }

    fn schedule_searches(&mut self, wanted: [Option<(&'static str, String)>; 2], cx: &mut Context<Self>) {
        for (slot, wanted) in wanted.into_iter().enumerate() {
            let model = self.model.clone();
            self.asking_files[slot] = wanted.map(|(command, query)| {
                cx.spawn(async move |this, cx| {
                    if !query.is_empty() {
                        cx.background_executor().timer(Duration::from_millis(120)).await;
                    }
                    let answer = cx.update(|cx| model.read(cx).call(command, json!({ "query": query }), cx));
                    let found = answer.await.unwrap_or_default();
                    let _ = this.update(cx, |this, cx| {
                        match command {
                            "fileSearch" => this.files.paths = (query, serde_json::from_value(found).unwrap_or_default()),
                            _ => this.files.text = (query, serde_json::from_value(found).unwrap_or_default()),
                        }
                        cx.notify();
                    });
                })
            });
        }
    }

    pub(super) fn ask_recent(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("workspaces", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let Ok(value) = answer.await else { return };
            let Ok(recent) = serde_json::from_value::<Vec<String>>(value) else { return };
            let _ = this.update(cx, |this, cx| {
                this.recent = recent;
                this.rebuild(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn ask_sessions(&mut self, cx: &mut Context<Self>) {
        if self.branches.is_some() {
            return;
        }
        self.ask_files(cx);
        let text = match self.read_query() {
            Query::Search(None | Some(Scope::Sessions), text) => text.to_owned(),
            _ => return,
        };
        self.request_session_page(text, 0, cx);
    }

    pub(super) fn request_session_page(&mut self, text: String, offset: usize, cx: &mut Context<Self>) {
        let model = self.model.clone();
        self.asking = Some(cx.spawn(async move |this, cx| {
            if !text.is_empty() && offset == 0 {
                cx.background_executor().timer(Duration::from_millis(120)).await;
            }
            let search = text.chars().count() >= 2;
            let answer = cx.update(|cx| match search {
                true => model.read(cx).call("searchSessions", json!({ "query": text, "offset": offset }), cx),
                false => model.read(cx).call("sessions", Value::Null, cx),
            });
            let Ok(found) = answer.await else { return };
            let _ = this.update(cx, |this, cx| {
                let locale = this.model.read(cx).store.locale();
                let page = if search { &found["results"] } else { &found };
                let results = read_sessions(page, SessionSearch { search, text: &text }, now(), locale);
                let total = found.get("total").and_then(Value::as_u64).map_or(results.len(), |count| count as usize);
                if offset == 0 {
                    this.sessions = SessionMatches { query: text, results, total };
                } else if this.sessions.query == text && this.sessions.results.len() == offset {
                    this.sessions.results.extend(results);
                    this.sessions.total = total;
                }
                cx.notify();
            });
        }));
    }
}
