use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Refresh,
    Install,
    Cancel,
    Enable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Index {
    Initialize,
    Cancel,
}

#[derive(Debug)]
pub struct Ticket {
    ticket: u64,
    previous: Option<Value>,
}

#[derive(Debug, Default)]
pub struct ManagedToolState {
    pub status: Option<Value>,
    pub failure: String,
    pub pending: Option<Request>,
    pub index_pending: Option<Index>,
    pub index_failure: String,
    root: Option<(String, String)>,
    queries: u64,
    querying: bool,
    operation: u64,
    index_operation: u64,
}

impl ManagedToolState {
    fn invalidate(&mut self) {
        self.queries += 1;
        self.querying = false;
    }

    fn keep_selected_root_index(&self, mut status: Value) -> Value {
        let own = self.root.as_ref().is_some_and(|(_, path)| status.pointer("/project/root") == Some(&json!(path)));
        if !own && let Some(map) = status.as_object_mut() {
            map.remove("project");
        }
        status
    }

    fn replace_tool_status(&mut self, status: Value) {
        self.status = Some(self.keep_selected_root_index(status)).filter(Value::is_object);
    }

    pub fn root_id(&self) -> Option<&str> {
        self.root.as_ref().map(|(id, _)| id.as_str())
    }

    pub fn select_root(&mut self, root: Option<(String, String)>) -> bool {
        if self.root == root {
            return false;
        }
        self.root = root;
        self.index_operation += 1;
        self.invalidate();
        if let Some(map) = self.status.as_mut().and_then(Value::as_object_mut) {
            map.remove("project");
        }
        if self.pending == Some(Request::Refresh) {
            self.pending = None;
        }
        self.index_pending = None;
        self.index_failure.clear();
        self.failure.clear();
        true
    }

    pub fn query(&mut self, silent: bool) -> Option<u64> {
        if self.querying {
            return None;
        }
        if !silent && self.pending.is_none() {
            self.pending = Some(Request::Refresh);
        }
        self.querying = true;
        Some(self.queries)
    }

    pub fn answered(&mut self, ticket: u64, answer: Result<Value, String>) {
        if ticket != self.queries {
            return;
        }
        self.querying = false;
        if self.pending == Some(Request::Refresh) {
            self.pending = None;
        }
        match answer {
            Ok(status) => {
                self.replace_tool_status(status);
                self.failure.clear();
            }
            Err(error) => self.failure = error,
        }
    }

    pub fn start_request(&mut self, kind: Request) -> Option<Ticket> {
        let cancels = kind == Request::Cancel && matches!(self.pending, Some(Request::Install | Request::Refresh));
        if self.index_pending.is_some() || (self.pending.is_some() && !cancels) {
            return None;
        }
        let previous = self.status.clone();
        self.operation += 1;
        self.invalidate();
        self.pending = Some(kind);
        self.failure.clear();
        if kind == Request::Install && let Some(map) = self.status.as_mut().and_then(Value::as_object_mut) {
            map.insert("state".into(), "installing".into());
            map.insert("progress".into(), json!({ "received": 0 }));
            map.remove("error");
        }
        Some(Ticket { ticket: self.operation, previous })
    }

    pub fn accept_action_answer(&mut self, ticket: Ticket, answer: Result<Value, String>) -> bool {
        if ticket.ticket != self.operation {
            return false;
        }
        self.invalidate();
        let kind = self.pending.take();
        match answer {
            Ok(status) => {
                self.replace_tool_status(status);
                self.failure.clear();
            }
            Err(error) => {
                if kind == Some(Request::Install) && self.state() == "installing" {
                    self.status = ticket.previous;
                }
                self.failure = error;
            }
        }
        true
    }

    pub fn state(&self) -> &str {
        self.status.as_ref().and_then(|status| status["state"].as_str()).unwrap_or_default()
    }

    pub fn index_state(&self) -> &str {
        self.status.as_ref().and_then(|status| status.pointer("/project/state")?.as_str()).unwrap_or_default()
    }

    pub fn polls(&self) -> bool {
        self.state() == "installing" || self.index_state() == "indexing"
    }

    pub fn index(&mut self, kind: Index) -> Option<(String, Ticket)> {
        let (id, path) = self.root.clone()?;
        let busy_index = self.index_pending.is_some()
            && !(kind == Index::Cancel && self.index_pending == Some(Index::Initialize));
        if self.state() != "ready"
            || self.pending.is_some()
            || busy_index
            || (kind == Index::Initialize && self.index_state() == "indexing")
        {
            return None;
        }
        let previous = self.status.as_ref().and_then(|status| status.get("project").cloned());
        self.index_operation += 1;
        self.invalidate();
        self.index_pending = Some(kind);
        self.index_failure.clear();
        if kind == Index::Initialize && let Some(map) = self.status.as_mut().and_then(Value::as_object_mut) {
            map.insert("project".into(), json!({ "root": path, "state": "indexing" }));
        }
        Some((id, Ticket { ticket: self.index_operation, previous }))
    }

    pub fn indexed(&mut self, ticket: Ticket, answer: Result<Value, String>) {
        if ticket.ticket != self.index_operation {
            return;
        }
        self.invalidate();
        let kind = self.index_pending.take();
        match answer {
            Ok(status) => {
                self.replace_tool_status(status);
                self.index_failure.clear();
            }
            Err(error) => {
                if kind == Some(Index::Initialize) && self.index_state() == "indexing"
                    && let Some(map) = self.status.as_mut().and_then(Value::as_object_mut)
                {
                    match ticket.previous {
                        Some(project) => map.insert("project".into(), project),
                        None => map.remove("project"),
                    };
                }
                self.index_failure = error;
            }
        }
    }
}
