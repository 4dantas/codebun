use super::ExtensionsScreen;
use crate::design::i18n::pick;
use gpui_kit::*;
use serde_json::Value;

#[derive(Default)]
pub(super) struct Discovery {
    pub(super) servers: Vec<Value>,
    pub(super) error: Option<String>,
    load: Option<Task<()>>,
}

impl Discovery {
    pub(super) fn is_loading(&self) -> bool {
        self.load.is_some() && self.servers.is_empty()
    }
}

impl ExtensionsScreen {
    pub(super) fn reload_discovery(&mut self, cx: &mut Context<Self>) {
        self.discovery.error = None;
        let answer = self.model.read(cx).call("mcpRegistryDiscover", Value::Null, cx);
        self.discovery.load = Some(cx.spawn(async move |this, cx| {
            let reply = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.discovery.load = None;
                this.discovery.error = match reply {
                    Ok(mut reply) if reply["servers"].is_array() => {
                        this.discovery.servers = super::hub_components::items(reply["servers"].take());
                        None
                    }
                    Ok(_) => Some(pick(&this.shown.locale, "Lista de servidores indisponível.", "Server list unavailable.").into()),
                    Err(error) => Some(error),
                };
                cx.notify();
            });
        }));
    }
}
