use super::*;

pub fn group_sessions(
    sessions: &[ResolvedSession],
    SessionGroups { grouping, folders, agent_name, hide_empty, now_ms }: SessionGroups<'_, impl Fn(&str) -> String>,
) -> Vec<SessionGroup<ResolvedSession>> {
    let mut group_order = Vec::new();
    let mut groups_by_key = HashMap::new();
    let mut add_session_to_group = |key: String, label, is_folder, session: Option<&ResolvedSession>| {
        let group = groups_by_key.entry(key.clone()).or_insert_with(|| {
            group_order.push(key.clone());
            SessionGroup { key, label, folder: is_folder, sessions: Vec::new() }
        });
        group.sessions.extend(session.cloned());
    };

    match grouping {
        SessionGrouping::Folder => {
            for folder in folders {
                add_session_to_group(folder.id.clone(), Some(folder.name.clone()), true, None);
            }
        }
        SessionGrouping::Date => {
            for key in DATE_GROUP_KEYS {
                add_session_to_group(key.to_owned(), None, false, None);
            }
        }
        _ => {}
    }

    let today_start = local_midnight_ms(now_ms, &chrono::Local);
    for session in sessions {
        let (key, label, is_folder) = session_group_key(session, GroupingKey { grouping, folders }, &agent_name, today_start);
        add_session_to_group(key, label, is_folder, Some(session));
    }
    if grouping == SessionGrouping::Folder {
        group_order.sort_by_key(|key| key == UNFILED_GROUP_KEY);
    }
    collect_visible_groups(group_order, groups_by_key, grouping == SessionGrouping::Folder && !hide_empty)
}

pub(super) fn session_group_key(
    session: &ResolvedSession,
    GroupingKey { grouping, folders }: GroupingKey<'_>,
    agent_name: &impl Fn(&str) -> String,
    today_start: i64,
) -> (String, Option<String>, bool) {
    match grouping {
        SessionGrouping::Folder => {
            let folder_id = session.folder.as_deref().filter(|id| folders.iter().any(|folder| folder.id == *id));
            (folder_id.unwrap_or(UNFILED_GROUP_KEY).to_owned(), None, folder_id.is_some())
        }
        SessionGrouping::Project => {
            let key = format!("project:{}", session.project.as_deref().unwrap_or(""));
            (key, session.project.clone(), false)
        }
        SessionGrouping::Agent => {
            (format!("agent:{}", session.engine), Some(agent_name(&session.engine)), false)
        }
        SessionGrouping::Date => (date_group_key(&session.created_at, today_start).to_owned(), None, false),
    }
}

pub(super) fn date_group_key(created_at: &str, today_start: i64) -> &'static str {
    let created_at = parse_iso_ms(created_at).unwrap_or(today_start);
    let age_days = (today_start - created_at) as f64 / MILLISECONDS_PER_DAY;
    if age_days <= 0.0 {
        "today"
    } else if age_days <= 1.0 {
        "yesterday"
    } else if age_days <= WEEK_GROUP_MAX_AGE_DAYS {
        "week"
    } else {
        "older"
    }
}

pub(super) fn collect_visible_groups(
    group_order: Vec<String>,
    mut groups_by_key: HashMap<String, SessionGroup<ResolvedSession>>,
    show_empty_folders: bool,
) -> Vec<SessionGroup<ResolvedSession>> {
    group_order
        .into_iter()
        .filter_map(|key| {
            let mut group = groups_by_key.remove(&key)?;
            if group.sessions.is_empty() && !(show_empty_folders && group.folder) {
                return None;
            }
            group.sessions.sort_by_key(|session| !is_session_waiting(session));
            Some(group)
        })
        .collect()
}
