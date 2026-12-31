use super::*;

impl HistoryView {
    pub(super) fn load_revisions(model: &Entity<Model>, path: &str, cx: &mut Context<Self>) {
        let saves_request = model.read(cx).call("fileHistoryList", json!({ "path": path }), cx);
        let rounds_request = model.read(cx).call("fileCheckpoints", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let (saved_revisions, agent_rounds) = (saves_request.await, rounds_request.await);
            this.update(cx, |this, cx| {
                match saved_revisions {
                    Ok(Value::Array(saved_revisions_json)) => {
                        let agent_rounds = agent_rounds
                            .ok()
                            .and_then(|rounds_json| rounds_json.as_array().map(|rounds_json| rounds(rounds_json)))
                            .unwrap_or_default();
                        let revisions = merge(saves(&saved_revisions_json), agent_rounds);
                        let newest_id = revisions.first().map(|revision| revision.id.clone());
                        this.list = Some(revisions);
                        if let Some(id) = newest_id {
                            this.select(id, cx);
                        }
                    }
                    _ => this.failure = Some(Failure::Unavailable),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn select(&mut self, id: String, cx: &mut Context<Self>) {
        self.selected = Some(id.clone());
        self.text = None;
        self.confirming = false;
        if self.failure == Some(Failure::Unavailable) {
            self.failure = None;
        }
        self.hunks.clear();
        let round = self.list.iter().flatten().find(|revision| revision.id == id).and_then(|revision| revision.round.as_ref());
        let (command, input) = match round {
            Some(round) => ("readFileCheckpoint", json!({ "path": self.path, "rootId": round.root, "checkpointRef": id })),
            None => ("fileHistoryRead", json!({ "path": self.path, "id": id })),
        };
        let task = self.model.read(cx).call(command, input, cx);
        cx.spawn(async move |this, cx| {
            let reply = task.await;
            this.update(cx, |this, cx| {
                if this.selected.as_deref() != Some(&id) {
                    return;
                }
                match reply {
                    Ok(revision_json) => {
                        let text = revision_json.as_str().map(str::to_owned);
                        this.diff = match &text {
                            Some(text) if this.current.len() <= MAX_COMPARED_TEXT_BYTES => diff_history(text, &this.current),
                            _ => Vec::new(),
                        };
                        this.hunks = text.as_ref().map_or_else(Vec::new, |text| hunks(text, &this.current, &this.diff));
                        this.text = Some(text);
                    }
                    Err(_) => this.failure = Some(Failure::Unavailable),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    pub(super) fn label(&self, key: &str) -> &'static str {
        let translate = |portuguese, english| pick(self.ui_locale, portuguese, english);
        match key {
            "revision" => translate("Revisões e rodadas do agente", "Revisions and agent rounds"),
            "hunk" => translate("Restaurar este trecho", "Restore this hunk"),
            "before" => translate("Antes da rodada", "Before round"),
            "loading" => translate("Carregando histórico…", "Loading history…"),
            "empty" => translate("Nenhuma revisão salva.", "No saved revisions yet."),
            "unavailable" => translate(
                "Não foi possível carregar o histórico. Reabra para tentar novamente.",
                "Could not load this history. Reopen it to try again.",
            ),
            "expired" => translate("Esta revisão não está mais disponível.", "This revision is no longer available."),
            "identical" => translate("Esta revisão é igual ao texto do editor.", "This revision matches the editor text."),
            "compare" => translate(
                "Comparação com o texto do editor ao abrir o histórico",
                "Comparison with the editor text when history was opened",
            ),
            "removed" => translate("− Revisão salva", "− Saved revision"),
            "added" => translate("+ Texto do editor", "+ Editor text"),
            "omitted" => translate("Algumas linhas estão ocultas nesta comparação.", "Some lines are hidden in this comparison."),
            "dirty" => translate(
                "Salve ou descarte as alterações pendentes antes de restaurar uma revisão.",
                "Save or discard your unsaved changes before restoring a revision.",
            ),
            "changed" => translate(
                "O arquivo ou o editor mudou. Reabra o histórico para comparar de novo.",
                "The file or editor changed. Reopen history to compare again.",
            ),
            "restore" => translate("Restaurar no editor", "Restore in editor"),
            "confirm" => translate(
                "Substituir o texto no editor por esta revisão? Salve para gravar no disco.",
                "Replace the editor text with this revision? Save to write it to disk.",
            ),
            _ => translate("Cancelar", "Cancel"),
        }
    }
}
