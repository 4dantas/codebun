use chrono::{Days, NaiveDate};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(in super::super) enum PreviewKind {
    Board,
    List,
    Timeline,
    Markdown,
    Html,
}

impl PreviewKind {
    pub(in super::super) fn shows_items(self) -> bool {
        matches!(self, Self::Board | Self::List | Self::Timeline)
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(in super::super) struct OptionPreview {
    pub(in super::super) kind: PreviewKind,
    #[serde(default)]
    pub(in super::super) content: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(in super::super) struct PreviewItem {
    pub(super) title: String,
    pub(super) id: Option<String>,
    pub(super) stage: Option<String>,
    pub(super) assignee: Option<String>,
    start: Option<String>,
    due: Option<String>,
}

fn calendar_date(text: Option<&str>) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(text?, "%Y-%m-%d").ok()
}

impl PreviewItem {
    pub(super) fn due_date(&self) -> Option<NaiveDate> {
        calendar_date(self.due.as_deref())
    }

    pub(super) fn period(&self) -> Option<(NaiveDate, NaiveDate)> {
        let (start, due) = (calendar_date(self.start.as_deref()), self.due_date());
        let first = start.or(due)?;
        let last = due.or(start)?;
        Some((first.min(last), first.max(last)))
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum StageProgress {
    Waiting,
    Active,
    Finished,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct TimeScale {
    pub(super) first: NaiveDate,
    pub(super) days: i64,
    pub(super) days_per_tick: i64,
}

const MAX_TIMELINE_TICKS: i64 = 8;

impl TimeScale {
    pub(super) fn ticks(self) -> impl Iterator<Item = NaiveDate> {
        (0..self.days)
            .step_by(self.days_per_tick as usize)
            .filter_map(move |day| self.first.checked_add_days(Days::new(day as u64)))
    }

    pub(super) fn position(self, date: NaiveDate) -> f32 {
        (date - self.first).num_days() as f32 / self.days as f32
    }

    pub(super) fn length(self, first: NaiveDate, last: NaiveDate) -> f32 {
        ((last - first).num_days() + 1) as f32 / self.days as f32
    }
}

#[derive(Clone, Default)]
pub(in super::super) struct Sample {
    original: Vec<PreviewItem>,
    items: Vec<PreviewItem>,
    pub(super) stages: Vec<String>,
    pub(super) assignees: Vec<String>,
    pub(super) shown_assignee: Option<String>,
}

fn collect_distinct<'a>(names: impl Iterator<Item = &'a String>) -> Vec<String> {
    names.fold(Vec::new(), |mut distinct, name| {
        if !distinct.contains(name) {
            distinct.push(name.clone());
        }
        distinct
    })
}

impl Sample {
    pub(in super::super) fn new(items: &[PreviewItem]) -> Self {
        Self {
            original: items.to_vec(),
            items: items.to_vec(),
            stages: collect_distinct(items.iter().filter_map(|item| item.stage.as_ref())),
            assignees: collect_distinct(items.iter().filter_map(|item| item.assignee.as_ref())),
            shown_assignee: None,
        }
    }

    pub(super) fn visible(&self) -> impl Iterator<Item = (usize, &PreviewItem)> {
        self.items.iter().enumerate().filter(|(_, item)| {
            self.shown_assignee.is_none() || item.assignee == self.shown_assignee
        })
    }

    pub(super) fn in_stage(&self, stage: Option<&str>) -> Vec<(usize, &PreviewItem)> {
        self.visible().filter(|(_, item)| item.stage.as_deref() == stage).collect()
    }

    pub(super) fn has_items_without_stage(&self) -> bool {
        self.items.iter().any(|item| item.stage.is_none())
    }

    pub(super) fn has_due_dates(&self) -> bool {
        self.items.iter().any(|item| item.due_date().is_some())
    }

    pub(super) fn move_to_stage(&mut self, item: usize, stage: &str) {
        if let Some(item) = self.items.get_mut(item) {
            item.stage = Some(stage.to_owned());
        }
    }

    pub(super) fn is_changed(&self) -> bool {
        self.items != self.original
    }

    pub(super) fn restore(&mut self) {
        self.items.clone_from(&self.original);
    }

    pub(super) fn progress(&self, stage: Option<&str>) -> StageProgress {
        match self.stages.iter().position(|name| Some(name.as_str()) == stage) {
            None | Some(0) => StageProgress::Waiting,
            Some(position) if position + 1 == self.stages.len() => StageProgress::Finished,
            Some(_) => StageProgress::Active,
        }
    }

    pub(super) fn time_scale(&self) -> Option<TimeScale> {
        let periods: Vec<_> = self.items.iter().filter_map(PreviewItem::period).collect();
        let first = periods.iter().map(|(first, _)| *first).min()?;
        let last = periods.iter().map(|(_, last)| *last).max()?;
        let days = (last - first).num_days() + 1;
        Some(TimeScale { first, days, days_per_tick: (days as u64).div_ceil(MAX_TIMELINE_TICKS as u64) as i64 })
    }

    pub(super) fn by_start(&self) -> Vec<(usize, &PreviewItem)> {
        let mut ordered: Vec<_> = self.visible().collect();
        ordered.sort_by_key(|(_, item)| item.period().map_or((true, NaiveDate::MAX), |(first, _)| (false, first)));
        ordered
    }
}

#[cfg(test)]
mod tests {
    use super::{PreviewItem, Sample, StageProgress};
    use serde_json::json;

    fn sample() -> Sample {
        let items: Vec<PreviewItem> = serde_json::from_value(json!([
            {"title":"Test", "stage":"To do", "assignee":"Ana", "start":"2026-05-14", "due":"2026-05-16"},
            {"title":"Configure", "stage":"Doing", "assignee":"Lia", "due":"2026-05-12"},
            {"title":"Map", "stage":"Done", "assignee":"Ana", "start":"2026-05-11", "due":"2026-05-11"},
            {"title":"Someday"}
        ])).unwrap();
        Sample::new(&items)
    }

    fn titles(items: Vec<(usize, &PreviewItem)>) -> Vec<&str> {
        items.into_iter().map(|(_, item)| item.title.as_str()).collect()
    }

    #[test]
    fn a_moved_item_changes_column_until_the_sample_is_restored() {
        let mut sample = sample();
        assert_eq!(titles(sample.in_stage(Some("Doing"))), ["Configure"]);
        sample.move_to_stage(0, "Doing");
        assert_eq!(titles(sample.in_stage(Some("Doing"))), ["Test", "Configure"]);
        assert!(sample.is_changed());
        sample.restore();
        assert_eq!(titles(sample.in_stage(Some("To do"))), ["Test"]);
        assert!(!sample.is_changed());
        assert!(sample.has_items_without_stage());
    }

    #[test]
    fn the_first_stage_waits_the_last_one_is_finished_and_the_others_are_active() {
        let sample = sample();
        assert_eq!(
            [Some("To do"), Some("Doing"), Some("Done"), None].map(|stage| sample.progress(stage)),
            [StageProgress::Waiting, StageProgress::Active, StageProgress::Finished, StageProgress::Waiting]
        );
    }

    #[test]
    fn the_timeline_orders_items_by_start_and_keeps_the_undated_ones_last() {
        let mut sample = sample();
        assert_eq!(titles(sample.by_start()), ["Map", "Configure", "Test", "Someday"]);
        let scale = sample.time_scale().unwrap();
        assert_eq!((scale.days, scale.days_per_tick), (6, 1));
        let (first, last) = sample.items[0].period().unwrap();
        assert_eq!((scale.position(first), scale.length(first, last)), (0.5, 0.5));
        sample.shown_assignee = Some("Ana".into());
        assert_eq!(titles(sample.by_start()), ["Map", "Test"]);
    }

    #[test]
    fn a_long_timeline_groups_days_so_the_labels_fit() {
        let items: Vec<PreviewItem> = serde_json::from_value(json!([
            {"title":"Quarter", "start":"2026-01-01", "due":"2026-03-31"}
        ])).unwrap();
        let scale = Sample::new(&items).time_scale().unwrap();
        assert_eq!((scale.days, scale.days_per_tick, scale.ticks().count()), (90, 12, 8));
        assert!(Sample::new(&[]).time_scale().is_none());
    }
}
