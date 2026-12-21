use super::*;

pub(super) fn elsewhere_by_workspace<'a>(
    background: &'a [BackgroundSession],
    here: &str,
) -> Vec<Vec<&'a BackgroundSession>> {
    let others: Vec<&BackgroundSession> = background.iter().filter(|session| session.workspace_id != here).collect();
    let mut groups: Vec<Vec<&BackgroundSession>> = Vec::new();
    for session in sort_waiting_first(&others, |session| is_background_waiting(session)) {
        match groups.iter_mut().find(|group| group[0].workspace_id == session.workspace_id) {
            Some(group) => group.push(session),
            None => groups.push(vec![session]),
        }
    }
    groups
}

pub(super) const FINISHED_BACKGROUND_STATE: &str = "finished";

pub(super) fn background_state(session: &BackgroundSession) -> SessionState {
    if is_background_waiting(session) {
        SessionState::Waiting
    } else {
        SessionState::parse(session.state.as_deref()).unwrap_or(SessionState::Running)
    }
}

pub(super) fn keep_finished_elsewhere(
    finished: &mut Vec<BackgroundSession>,
    previous_background: &[BackgroundSession],
    next_background: &[BackgroundSession],
    failed_sessions: &HashSet<String>,
    open_session_id: Option<&str>,
) {
    let is_live = |id: &str| next_background.iter().any(|session| session.id == id);
    let is_open = |id: &str| open_session_id == Some(id);
    finished.retain(|session| !is_live(&session.id) && !is_open(&session.id));
    for session in previous_background {
        if is_live(&session.id) || is_open(&session.id) || finished.iter().any(|kept| kept.id == session.id) {
            continue;
        }
        let state = if failed_sessions.contains(&session.id) { "failed" } else { FINISHED_BACKGROUND_STATE };
        finished.push(BackgroundSession { waiting: false, state: Some(state.to_owned()), ..session.clone() });
    }
}

#[cfg(test)]
pub fn session_state(summary: &SessionSummary) -> SessionState {
    let explicit = SessionState::parse(summary.state.as_deref());
    if summary.running == Some(true) {
        return if summary.waiting == Some(true) || explicit == Some(SessionState::Waiting) {
            SessionState::Waiting
        } else {
            SessionState::Running
        };
    }
    if summary.running != Some(false)
        && matches!(
            explicit,
            Some(SessionState::Running | SessionState::Waiting)
        )
    {
        return explicit.unwrap_or(SessionState::Idle);
    }
    if explicit == Some(SessionState::Failed) {
        return SessionState::Failed;
    }
    if explicit == Some(SessionState::Finished)
        || summary.finished_at.is_some()
        || summary.unseen == Some(true)
    {
        return SessionState::Finished;
    }
    SessionState::Idle
}

pub fn sort_waiting_first<T: Clone>(list: &[T], is_waiting: impl Fn(&T) -> bool) -> Vec<T> {
    let mut sorted = list.to_vec();
    sorted.sort_by_key(|item| !is_waiting(item));
    sorted
}

fn is_in_filter_scope(session: &ResolvedSession, filter: SessionFilter) -> bool {
    match filter {
        SessionFilter::Archived => session.archived,
        SessionFilter::Snoozed => session.snoozed && !session.archived,
        _ => !session.archived && !session.snoozed,
    }
}

pub fn matches_session(
    session: &ResolvedSession,
    query: &str,
    filter: SessionFilter,
    workspace_name: &str,
    agents: &crate::design::agents::Agents,
) -> bool {
    if !is_in_filter_scope(session, filter) {
        return false;
    }
    match filter {
        SessionFilter::All | SessionFilter::Archived | SessionFilter::Snoozed => {}
        SessionFilter::Working => {
            if !session.running {
                return false;
            }
        }
        SessionFilter::Waiting => {
            if session.state != SessionState::Waiting && !session.needs_you {
                return false;
            }
        }
        SessionFilter::Finished => {
            if session.state != SessionState::Finished {
                return false;
            }
        }
    }
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return true;
    }
    let project = session.project.as_deref().unwrap_or(workspace_name);
    let haystack = format!(
        "{} {} {}",
        session.title,
        agents.name(&session.engine),
        project
    )
    .to_lowercase();
    trimmed
        .to_lowercase()
        .split_whitespace()
        .all(|word| haystack.contains(word))
}

pub fn merge_background_sessions(
    sessions: &[Arc<SessionSummary>],
    background: &[BackgroundSession],
    current_live: Option<&CurrentSessionLive>,
    current_id: Option<&str>,
) -> MergedSessions {
    let background_by_id: HashMap<_, _> = background
        .iter()
        .map(|session| (session.id.as_str(), session))
        .collect();
    let here = sessions
        .iter()
        .map(|session| {
            let is_current = current_id.map_or(session.current, |id| session.id == id);
            let background_session = background_by_id.get(session.id.as_str()).copied();
            resolve_session(session, is_current, current_live, background_session)
        })
        .collect();
    let elsewhere: Vec<_> = background
        .iter()
        .filter(|background_session| !sessions.iter().any(|session| session.id == background_session.id))
        .cloned()
        .collect();

    MergedSessions { here, elsewhere: sort_waiting_first(&elsewhere, is_background_waiting) }
}

pub(super) fn is_background_waiting(session: &BackgroundSession) -> bool {
    session.waiting || session.state.as_deref() == Some("waiting")
}

struct SessionActivity {
    state: SessionState,
    started_at: Option<String>,
    updated_at: Option<String>,
    finished_at: Option<String>,
    is_unseen: bool,
}

pub(super) fn resolve_session(
    session: &SessionSummary,
    is_current: bool,
    current_live: Option<&CurrentSessionLive>,
    background_session: Option<&BackgroundSession>,
) -> ResolvedSession {
    let recorded_state = SessionState::parse(session.state.as_deref());
    let was_running = session.running == Some(true)
        || matches!(recorded_state, Some(SessionState::Running | SessionState::Waiting));
    let activity = if is_current {
        resolve_current_activity(session, recorded_state, was_running, current_live)
    } else if let Some(background_session) = background_session {
        resolve_background_activity(session, background_session)
    } else {
        resolve_inactive_activity(session, recorded_state, was_running)
    };

    let needs_you = session.needs_you == Some(true) && !activity.state.is_active();
    ResolvedSession {
        id: session.id.clone(),
        title: session.title.clone(),
        engine: session.engine.clone(),
        created_at: session.created_at.clone(),
        current: is_current,
        held_elsewhere: session.held_elsewhere,
        folder: session.folder.clone(),
        project: session.project.clone(),
        running: activity.state.is_active(),
        waiting: activity.state == SessionState::Waiting,
        state: if needs_you && activity.state != SessionState::Failed { SessionState::Waiting } else { activity.state },
        started_at: activity.started_at,
        updated_at: activity.updated_at,
        finished_at: activity.finished_at,
        unseen: activity.is_unseen,
        starred: session.starred.unwrap_or(false),
        archived: session.archived.unwrap_or(false),
        snoozed: session.snoozed.unwrap_or(false),
        snoozed_until: session.snoozed_until.clone(),
        needs_you,
    }
}

fn resolve_current_activity(
    session: &SessionSummary,
    recorded_state: Option<SessionState>,
    was_running: bool,
    current_live: Option<&CurrentSessionLive>,
) -> SessionActivity {
    let is_active = current_live.map_or(was_running, |live| {
        matches!(live.state, SessionState::Running | SessionState::Waiting)
    });
    let is_waiting = current_live.map_or_else(
        || is_active && (session.waiting == Some(true) || recorded_state == Some(SessionState::Waiting)),
        |live| live.state == SessionState::Waiting,
    );
    let has_failed = !is_active &&
        current_live.map_or(recorded_state == Some(SessionState::Failed), |live| {
            live.state == SessionState::Failed || (live.state == SessionState::Idle && recorded_state == Some(SessionState::Failed))
        });
    let is_finished = !is_active
        && (current_live.is_some_and(|live| live.state == SessionState::Finished)
            || recorded_state == Some(SessionState::Finished)
            || session.finished_at.is_some()
            || (current_live.is_some() && was_running));

    SessionActivity {
        state: if is_waiting {
            SessionState::Waiting
        } else if is_active {
            SessionState::Running
        } else {
            inactive_state(has_failed, is_finished)
        },
        started_at: is_active.then(|| {
            current_live.and_then(|live| live.started_at.clone()).or_else(|| session.started_at.clone())
        }).flatten(),
        updated_at: session.updated_at.clone(),
        finished_at: (is_finished || has_failed).then(|| {
            current_live.and_then(|live| live.finished_at.clone()).or_else(|| session.finished_at.clone())
        }).flatten(),
        is_unseen: false,
    }
}

fn resolve_background_activity(session: &SessionSummary, background: &BackgroundSession) -> SessionActivity {
    SessionActivity {
        state: if is_background_waiting(background) { SessionState::Waiting } else { SessionState::Running },
        started_at: background.started_at.clone().or_else(|| session.started_at.clone()),
        updated_at: background.updated_at.clone().or_else(|| session.updated_at.clone()),
        finished_at: session.finished_at.clone(),
        is_unseen: false,
    }
}

fn resolve_inactive_activity(
    session: &SessionSummary,
    recorded_state: Option<SessionState>,
    was_running: bool,
) -> SessionActivity {
    if session.held_elsewhere && was_running {
        return SessionActivity {
            state: if session.waiting == Some(true) || recorded_state == Some(SessionState::Waiting) {
                SessionState::Waiting
            } else {
                SessionState::Running
            },
            started_at: session.started_at.clone(),
            updated_at: session.updated_at.clone(),
            finished_at: None,
            is_unseen: false,
        };
    }
    let has_failed = recorded_state == Some(SessionState::Failed);
    let is_finished = was_running
        || recorded_state == Some(SessionState::Finished)
        || session.finished_at.is_some()
        || session.unseen == Some(true);

    SessionActivity {
        state: inactive_state(has_failed, is_finished),
        started_at: None,
        updated_at: session.updated_at.clone(),
        finished_at: if is_finished || has_failed {
            session.finished_at.clone().or_else(|| session.updated_at.clone())
        } else {
            None
        },
        is_unseen: session.unseen.unwrap_or(is_finished && !has_failed && was_running),
    }
}

fn inactive_state(has_failed: bool, is_finished: bool) -> SessionState {
    if has_failed {
        SessionState::Failed
    } else if is_finished {
        SessionState::Finished
    } else {
        SessionState::Idle
    }
}

impl SidebarSnapshot {
    pub(super) fn shows_another_space(&self) -> bool {
        let spaces = &self.project_spaces;
        spaces.selected_id != ALL_PROJECTS && !spaces.current_id.is_empty() && spaces.selected_id != spaces.current_id
    }

    pub(super) fn lists_only_archived_projects(&self) -> bool {
        self.shows_another_space() && self.projects.iter().all(|project| project.archived)
    }
}

pub fn partition_sidebar_sections(
    matches: &[ResolvedSession],
) -> (Vec<ResolvedSession>, Vec<ResolvedSession>) {
    let (starred, others): (Vec<ResolvedSession>, Vec<ResolvedSession>) =
        matches.iter().cloned().partition(|session| session.starred);
    (sort_waiting_first(&starred, is_session_waiting), sort_waiting_first(&others, is_session_waiting))
}

pub fn collapse_recents(recents: Vec<ResolvedSession>, limit: usize) -> (Vec<ResolvedSession>, usize) {
    visible_recents(recents, limit, |_| false)
}

pub(super) fn visible_recents(
    recents: Vec<ResolvedSession>,
    limit: usize,
    keep_visible: impl Fn(&ResolvedSession) -> bool,
) -> (Vec<ResolvedSession>, usize) {
    let total = recents.len();
    let shown: Vec<ResolvedSession> = recents
        .into_iter()
        .enumerate()
        .filter(|(index, session)| *index < limit || session.current || session.running || session.waiting || keep_visible(session))
        .map(|(_, session)| session)
        .collect();
    let hidden = total - shown.len();
    (shown, hidden)
}

pub(super) fn local_midnight_ms<Z: chrono::TimeZone>(now_ms: i64, zone: &Z) -> i64 {
    chrono::DateTime::from_timestamp_millis(now_ms)
        .and_then(|now| now.with_timezone(zone).date_naive().and_hms_opt(0, 0, 0))
        .and_then(|midnight| {
            zone.from_local_datetime(&midnight).earliest().or_else(|| zone.from_local_datetime(&(midnight + chrono::Duration::hours(1))).earliest())
        })
        .map_or(now_ms, |midnight| midnight.timestamp_millis())
}

fn is_session_waiting(session: &ResolvedSession) -> bool {
    session.state == SessionState::Waiting || session.waiting
}

const UNFILED_GROUP_KEY: &str = "none";
const DATE_GROUP_KEYS: [&str; 4] = ["today", "yesterday", "week", "older"];
const MILLISECONDS_PER_DAY: f64 = 86_400_000.0;
const WEEK_GROUP_MAX_AGE_DAYS: f64 = 7.0;

pub fn group_sessions(
    sessions: &[ResolvedSession],
    grouping: SessionGrouping,
    folders: &[SessionFolder],
    agent_name: impl Fn(&str) -> String,
    hide_empty: bool,
    now_ms: i64,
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
        let (key, label, is_folder) = session_group_key(session, grouping, folders, &agent_name, today_start);
        add_session_to_group(key, label, is_folder, Some(session));
    }
    if grouping == SessionGrouping::Folder {
        group_order.sort_by_key(|key| key == UNFILED_GROUP_KEY);
    }
    collect_visible_groups(group_order, groups_by_key, grouping == SessionGrouping::Folder && !hide_empty)
}

fn session_group_key(
    session: &ResolvedSession,
    grouping: SessionGrouping,
    folders: &[SessionFolder],
    agent_name: &impl Fn(&str) -> String,
    today_start: i64,
) -> (String, Option<String>, bool) {
    match grouping {
        SessionGrouping::Folder => {
            let folder_id = session.folder.as_deref()
                .filter(|id| folders.iter().any(|folder| folder.id == *id));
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

fn date_group_key(created_at: &str, today_start: i64) -> &'static str {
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

fn collect_visible_groups(
    group_order: Vec<String>,
    mut groups_by_key: HashMap<String, SessionGroup<ResolvedSession>>,
    show_empty_folders: bool,
) -> Vec<SessionGroup<ResolvedSession>> {
    group_order.into_iter().filter_map(|key| {
        let mut group = groups_by_key.remove(&key)?;
        if group.sessions.is_empty() && !(show_empty_folders && group.folder) {
            return None;
        }
        group.sessions.sort_by_key(|session| !is_session_waiting(session));
        Some(group)
    }).collect()
}
