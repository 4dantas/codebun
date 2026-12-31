use super::desktop_session::{open_proxy, unavailable};
use super::protocol::Failure;
use std::collections::HashMap;
use zbus::proxy::SignalStream;
use zbus::zvariant::OwnedValue;
use zbus::{Connection, Proxy};

const DISPLAY_CONFIG: &str = "org.gnome.Mutter.DisplayConfig";
const DISPLAY_CONFIG_PATH: &str = "/org/gnome/Mutter/DisplayConfig";
const LAYOUT_IN_LOGICAL_UNITS: u32 = 1;

type Properties = HashMap<String, OwnedValue>;
type MonitorId = (String, String, String, String);
type Mode = (String, i32, i32, f64, f64, Vec<f64>, Properties);
type PhysicalMonitor = (MonitorId, Vec<Mode>, Properties);
type LogicalMonitor = (i32, i32, f64, u32, bool, Vec<MonitorId>, Properties);
type DisplayState = (u32, Vec<PhysicalMonitor>, Vec<LogicalMonitor>, Properties);

pub(super) struct ConnectedMonitor {
    pub(super) connector: String,
    pub(super) name: String,
    pub(super) is_primary: bool,
    pub(super) pixels_per_unit: f64,
}

async fn open_display_config(connection: &Connection) -> zbus::Result<Proxy<'static>> {
    open_proxy(
        connection,
        DISPLAY_CONFIG,
        DISPLAY_CONFIG_PATH,
        DISPLAY_CONFIG,
    )
    .await
}

pub(super) async fn receive_monitor_changes(
    connection: &Connection,
) -> zbus::Result<SignalStream<'static>> {
    open_display_config(connection)
        .await?
        .receive_signal("MonitorsChanged")
        .await
}

pub(super) async fn list_monitors(
    connection: &Connection,
) -> Result<Vec<ConnectedMonitor>, Failure> {
    let display_config = open_display_config(connection).await.map_err(unavailable)?;
    let state: DisplayState = display_config
        .call("GetCurrentState", &())
        .await
        .map_err(unavailable)?;
    let monitors = primary_first(state);
    if monitors.is_empty() {
        return Err(unavailable("GNOME reports no active monitor"));
    }
    Ok(monitors)
}

fn primary_first((_, physical, mut logical, properties): DisplayState) -> Vec<ConnectedMonitor> {
    let layout_mode = properties
        .get("layout-mode")
        .and_then(|mode| mode.downcast_ref::<u32>().ok());
    let has_logical_layout = layout_mode == Some(LAYOUT_IN_LOGICAL_UNITS);
    logical.sort_by_key(|(x, y, _, _, is_primary, ..)| (!is_primary, *x, *y));
    logical
        .into_iter()
        .filter_map(|(_, _, scale, _, is_primary, mirrored, _)| {
            let connector = mirrored.into_iter().next()?.0;
            let name = name_monitor(&physical, &connector);
            Some(ConnectedMonitor {
                connector,
                name,
                is_primary,
                pixels_per_unit: if has_logical_layout { scale } else { 1.0 },
            })
        })
        .collect()
}

fn name_monitor(physical: &[PhysicalMonitor], connector: &str) -> String {
    let display_name = physical
        .iter()
        .find(|(id, ..)| id.0 == connector)
        .and_then(|(_, _, properties)| properties.get("display-name"))
        .and_then(|name| name.downcast_ref::<&str>().ok());
    match display_name {
        Some(name) => format!("{name} ({connector})"),
        None => connector.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zbus::zvariant::{Str, Value};

    fn identify(connector: &str) -> MonitorId {
        (connector.into(), "GSM".into(), "LG".into(), "1".into())
    }

    fn describe(connector: &str, name: Option<&str>) -> PhysicalMonitor {
        let properties = name.map(|name| {
            let name = OwnedValue::try_from(Value::Str(Str::from(name.to_owned()))).unwrap();
            ("display-name".to_owned(), name)
        });
        (
            identify(connector),
            Vec::new(),
            properties.into_iter().collect(),
        )
    }

    fn three_monitors(layout_mode: u32) -> DisplayState {
        let place = |x, y, scale, is_primary, connector| {
            let mirrored = vec![identify(connector)];
            (x, y, scale, 0, is_primary, mirrored, Properties::new())
        };
        (
            1,
            vec![
                describe("DP-1", Some("LG 34\"")),
                describe("eDP-1", Some("Tela embutida")),
                describe("HDMI-1", None),
            ],
            vec![
                place(1920, 0, 1.0, false, "DP-1"),
                place(0, 1080, 1.5, false, "eDP-1"),
                place(1920, 1080, 1.0, true, "HDMI-1"),
            ],
            Properties::from([("layout-mode".to_owned(), OwnedValue::from(layout_mode))]),
        )
    }

    #[test]
    fn lists_the_primary_monitor_first_and_the_others_from_left_to_right() {
        let monitors = primary_first(three_monitors(LAYOUT_IN_LOGICAL_UNITS));
        let names: Vec<_> = monitors
            .iter()
            .map(|monitor| monitor.name.as_str())
            .collect();
        assert_eq!(names, ["HDMI-1", "Tela embutida (eDP-1)", "LG 34\" (DP-1)"]);
        assert!(monitors[0].is_primary && !monitors[1].is_primary);
    }

    #[test]
    fn pointer_positions_follow_the_monitor_scale_only_in_a_logical_layout() {
        let scales = |layout_mode| {
            let monitors = primary_first(three_monitors(layout_mode));
            monitors.iter().map(|monitor| monitor.pixels_per_unit).collect::<Vec<_>>()
        };
        assert_eq!(scales(LAYOUT_IN_LOGICAL_UNITS), [1.0, 1.5, 1.0]);
        assert_eq!(scales(2), [1.0, 1.0, 1.0]);
    }
}
