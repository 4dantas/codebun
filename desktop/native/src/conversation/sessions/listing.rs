mod resolution;
pub(super) use resolution::resolve_session;

mod grouping;
pub use grouping::group_sessions;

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

pub(crate) struct SessionTransition<'a> {
    pub(crate) previous_background: &'a [BackgroundSession],
    pub(crate) next_background: &'a [BackgroundSession],
    pub(crate) failed_sessions: &'a HashSet<String>,
}

pub(super) fn keep_finished_elsewhere(
    finished: &mut Vec<BackgroundSession>,
    SessionTransition { previous_background, next_background, failed_sessions }: SessionTransition<'_>,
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

pub(crate) struct SessionQuery<'a> {
    pub(crate) query: &'a str,
    pub(crate) filter: SessionFilter,
    pub(crate) workspace_name: &'a str,
}

pub fn matches_session(
    session: &ResolvedSession,
    SessionQuery { query, filter, workspace_name }: SessionQuery<'_>,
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
        .filter(|(index, session)| {
            let is_active = session.current || session.running || session.waiting;
            *index < limit || is_active || keep_visible(session)
        })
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

pub(crate) struct SessionGroups<'a, AgentName> {
    pub(crate) grouping: SessionGrouping,
    pub(crate) folders: &'a [SessionFolder],
    pub(crate) agent_name: AgentName,
    pub(crate) hide_empty: bool,
    pub(crate) now_ms: i64,
}

struct GroupingKey<'a> {
    grouping: SessionGrouping,
    folders: &'a [SessionFolder],
}
