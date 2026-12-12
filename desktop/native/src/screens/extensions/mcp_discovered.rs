use super::ExtensionsScreen;
use gpui_kit::*;
use serde_json::Value;

#[derive(Default)]
pub(super) struct Discovery {
    pub(super) servers: Vec<Value>,
    load: Option<Task<()>>,
}

impl ExtensionsScreen {
    pub(super) fn reload_discovery(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("mcpRegistryDiscover", Value::Null, cx);
        self.discovery.load = Some(cx.spawn(async move |this, cx| {
            let reply = answer.await;
            let _ = this.update(cx, |this, cx| {
                if let Ok(mut reply) = reply && reply["servers"].is_array() {
                    this.discovery.servers = super::hub_components::items(reply["servers"].take());
                }
                cx.notify();
            });
        }));
    }
}
