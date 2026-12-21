use std::time::Duration;

use gpui_kit::*;
use serde_json::{Value, json};

use super::catalog::{self, Verb};
use super::managed_tool_state::{Index, Request, ManagedToolState};
use super::{ExtensionsScreen, ManagedToolKind};

impl ExtensionsScreen {
    pub(super) fn index_root(&self) -> Option<(String, String)> {
        self.shown.root.as_ref().filter(|root| root.2).map(|(id, path, _)| (id.clone(), path.clone()))
    }

    pub(super) fn follow_root(&mut self, cx: &mut Context<Self>) {
        let root = self.index_root();
        if self.graph.select_root(root) {
            self.mcp.access = Value::Null;
            self.reload_mcp_registry(cx);
            self.refresh_tool(ManagedToolKind::Graph, true, cx);
        }
    }

    pub(super) fn follow_rtk_snapshot(&mut self, cx: &mut Context<Self>) {
        if self.followed_rtk_snapshot == self.shown.rtk {
            return;
        }
        self.followed_rtk_snapshot = self.shown.rtk.clone();
        self.refresh_tool(ManagedToolKind::Rtk, true, cx);
    }

    pub(super) fn tool(&self, which: ManagedToolKind) -> &ManagedToolState {
        match which {
            ManagedToolKind::Browser => &self.browser,
            ManagedToolKind::Graph => &self.graph,
            ManagedToolKind::Rtk => &self.rtk,
        }
    }

    fn tool_mut(&mut self, which: ManagedToolKind) -> &mut ManagedToolState {
        match which {
            ManagedToolKind::Browser => &mut self.browser,
            ManagedToolKind::Graph => &mut self.graph,
            ManagedToolKind::Rtk => &mut self.rtk,
        }
    }

    fn status_call(&mut self, which: ManagedToolKind, cx: &mut Context<Self>) -> Task<Result<Value, String>> {
        let (name, input) = match which {
            ManagedToolKind::Browser => ("browserStatus", Value::Null),
            ManagedToolKind::Rtk => ("rtkStatus", Value::Null),
            ManagedToolKind::Graph => {
                ("codegraphStatus", self.graph.root_id().map_or(Value::Null, |id| json!({ "rootId": id })))
            }
        };
        self.model.read(cx).call(name, input, cx)
    }

    pub(super) fn refresh_tool(&mut self, which: ManagedToolKind, silent: bool, cx: &mut Context<Self>) {
        let Some(ticket) = self.tool_mut(which).query(silent) else { return };
        let answer = self.status_call(which, cx);
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.tool_mut(which).answered(ticket, answer);
                this.schedule_status_poll(which, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn schedule_status_poll(&mut self, which: ManagedToolKind, cx: &mut Context<Self>) {
        self.polls[which as usize] = self.tool(which).polls().then(|| {
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                let _ = this.update(cx, |this, cx| this.refresh_tool(which, true, cx));
            })
        });
    }

    pub(super) fn run_tool_request(&mut self, which: ManagedToolKind, kind: Request, enabled: bool, cx: &mut Context<Self>) {
        let Some(ticket) = self.tool_mut(which).start_request(kind) else { return };
        let verb = match kind {
            Request::Install => Verb::Install,
            Request::Cancel => Verb::Cancel,
            _ if enabled => Verb::Enable,
            _ => Verb::Disable,
        };
        let (name, input) = catalog::command(which.id(), verb, false);
        let done = self.model.read(cx).call(name, input, cx);
        self.schedule_status_poll(which, cx);
        cx.spawn(async move |this, cx| {
            let answer = match done.await {
                Ok(_) => {
                    let Ok(status) = this.update(cx, |this, cx| this.status_call(which, cx)) else { return };
                    status.await
                }
                Err(error) => Err(error),
            };
            let _ = this.update(cx, |this, cx| {
                let failed = answer.is_err();
                if this.tool_mut(which).accept_action_answer(ticket, answer) {
                    if !failed && which == ManagedToolKind::Graph {
                        this.refresh_tool(which, true, cx);
                    }
                    this.schedule_status_poll(which, cx);
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn index(&mut self, kind: Index, cx: &mut Context<Self>) {
        let Some((root, ticket)) = self.graph.index(kind) else { return };
        let name = match kind {
            Index::Initialize => "codegraphInitialize",
            Index::Cancel => "codegraphCancelInitialize",
        };
        let answer = self.model.read(cx).call(name, json!({ "rootId": root }), cx);
        self.schedule_status_poll(ManagedToolKind::Graph, cx);
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.graph.indexed(ticket, answer);
                this.schedule_status_poll(ManagedToolKind::Graph, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}
