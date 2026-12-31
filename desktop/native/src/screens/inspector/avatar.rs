use std::collections::HashMap;

use gpui_kit::*;

use crate::design::{art, theme::Theme};
use crate::design::format::seed_hash;
use crate::screens::orchestrator::model::{self, NativeAgent, Task};

const CHARACTER_COLUMNS: usize = 4;
const BACKGROUNDS: [u32; 8] = [0xdce8d8, 0xd8e5f4, 0xf4ddd0, 0xe4def3, 0xffcfdf, 0xffe59a, 0x9ee5dc, 0xb2bffa];
const EXPRESSION_ROWS: usize = 3;
const BADGE_RATIO: f32 = 0.42;
const MIN_BADGE_SIZE: f32 = 10.;
const BADGE_OVERHANG: f32 = 4.;
const ENGINE_MARK_RATIO: f32 = 0.62;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Expression {
    Attentive,
    Focused,
    Happy,
}

#[derive(Default)]
pub(crate) struct AvatarPalette {
    assignments: HashMap<String, usize>,
    color_counts: [usize; BACKGROUNDS.len()],
    character_counts: [[usize; BACKGROUNDS.len()]; CHARACTER_COLUMNS],
}

impl AvatarPalette {
    pub(super) fn assign_agents(&mut self, tasks: &[Task], natives: &[NativeAgent]) {
        let new_tasks = tasks
            .iter()
            .filter(|task| !self.assignments.contains_key(&task.id))
            .map(|task| (model::millis(&task.created_at).unwrap_or_default(), task.id.as_str()));
        let new_natives = natives
            .iter()
            .filter(|agent| !self.assignments.contains_key(&agent.id))
            .map(|agent| (agent.started_at, agent.id.as_str()));
        let mut arrivals: Vec<_> = new_tasks.chain(new_natives).collect();
        arrivals.sort_unstable();
        for (_, agent_id) in arrivals {
            self.assign_color(agent_id);
        }
    }

    fn assign_color(&mut self, agent_id: &str) {
        if self.assignments.contains_key(agent_id) {
            return;
        }
        let seed = seed_hash(agent_id) as usize;
        let column = seed % CHARACTER_COLUMNS;
        let preferred = seed % BACKGROUNDS.len();
        let color = (preferred..preferred + BACKGROUNDS.len())
            .map(|index| index % BACKGROUNDS.len())
            .min_by_key(|&index| (self.color_counts[index], self.character_counts[column][index]))
            .unwrap_or(preferred);
        self.assignments.insert(agent_id.to_owned(), color);
        self.color_counts[color] += 1;
        self.character_counts[column][color] += 1;
    }

    pub(crate) fn avatar(&self, agent_id: &str, state: &str) -> Avatar {
        let seed = seed_hash(agent_id) as usize;
        let color = self.assignments.get(agent_id).copied().unwrap_or(seed % BACKGROUNDS.len());
        Avatar {
            column: seed % CHARACTER_COLUMNS,
            background: BACKGROUNDS[color],
            expression: Expression::for_state(state),
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Avatar {
    column: usize,
    background: u32,
    expression: Expression,
}

impl Expression {
    fn for_state(state: &str) -> Self {
        match state {
            "running" => Expression::Focused,
            "completed" => Expression::Happy,
            _ => Expression::Attentive,
        }
    }
}

impl Avatar {
    pub(crate) fn render(self, size: f32, engine: &str, theme: &Theme) -> Div {
        let illustration = img("avatars/agents.svg")
            .absolute()
            .left(px(-(self.column as f32) * size))
            .top(px(-f32::from(self.expression as u8) * size))
            .w(px(size * CHARACTER_COLUMNS as f32))
            .h(px(size * EXPRESSION_ROWS as f32));
        div()
            .relative()
            .size(px(size))
            .flex_shrink_0()
            .rounded_full()
            .bg(rgb(self.background))
            .child(div().absolute().inset_0().overflow_hidden().child(illustration))
            .child(engine_badge(size, engine, theme))
    }
}

fn engine_badge(avatar_size: f32, engine: &str, theme: &Theme) -> Div {
    let size = (avatar_size * BADGE_RATIO).round().max(MIN_BADGE_SIZE);
    div()
        .absolute()
        .right(px(-BADGE_OVERHANG))
        .bottom(px(-BADGE_OVERHANG))
        .size(px(size))
        .flex()
        .items_center()
        .justify_center()
        .rounded_full()
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
        .child(art::engine_mark(engine, (size * ENGINE_MARK_RATIO).round(), theme))
}

#[cfg(test)]
mod tests {
    use super::{AvatarPalette, BACKGROUNDS, CHARACTER_COLUMNS, EXPRESSION_ROWS, Expression, NativeAgent, Task};
    use crate::design::raster;
    use std::collections::HashSet;

    #[test]
    fn task_state_changes_only_the_expression() {
        let agent_id = "agent-1";
        let mut palette = AvatarPalette::default();
        palette.assign_agents(
            &[Task {
                id: agent_id.into(),
                ..Task::default()
            }],
            &[],
        );
        let initial = palette.avatar(agent_id, "queued");
        let states = [
            ("waiting", Expression::Attentive),
            ("running", Expression::Focused),
            ("completed", Expression::Happy),
            ("failed", Expression::Attentive),
            ("cancelled", Expression::Attentive),
        ];
        for (state, expression) in states {
            let avatar = palette.avatar(agent_id, state);
            assert_eq!(avatar.column, initial.column);
            assert_eq!(avatar.background, initial.background);
            assert_eq!(avatar.expression, expression);
        }
    }

    #[test]
    fn delegates_and_native_agents_share_eight_stable_colors() {
        let mut tasks: Vec<_> = (0..BACKGROUNDS.len() - 1)
            .map(|index| Task {
                id: format!("delegate-{index}"),
                ..Task::default()
            })
            .collect();
        let native = NativeAgent {
            id: "native".into(),
            ..NativeAgent::default()
        };
        let mut palette = AvatarPalette::default();
        palette.assign_agents(&tasks, std::slice::from_ref(&native));
        let assignments = palette.assignments.clone();
        let mut colors = HashSet::from([palette.avatar(&native.id, "running").background]);
        for task in &tasks {
            assert!(colors.insert(palette.avatar(&task.id, "waiting").background));
        }
        assert_eq!(colors, HashSet::from(BACKGROUNDS));
        tasks.reverse();
        palette.assign_agents(&tasks, std::slice::from_ref(&native));
        assert_eq!(palette.assignments, assignments);
        let mut reopened = AvatarPalette::default();
        reopened.assign_agents(&tasks, &[native]);
        assert_eq!(reopened.assignments, assignments);
        palette.assign_agents(
            &[Task {
                id: "late".into(),
                ..Task::default()
            }],
            &[],
        );
        for (agent_id, color) in assignments {
            assert_eq!(palette.avatar(&agent_id, "completed").background, BACKGROUNDS[color]);
        }
    }

    #[test]
    fn repeated_characters_use_distinct_colors_even_when_ids_prefer_the_same_color() {
        let mut palette = AvatarPalette::default();
        let mut colors = HashSet::new();
        let matching_ids = [
            "agent-1", "agent-9", "agent-10", "agent-18", "agent-21", "agent-29", "agent-36", "agent-47",
        ];
        for agent_id in matching_ids {
            palette.assign_color(agent_id);
            let avatar = palette.avatar(agent_id, "running");
            assert_eq!(avatar.column, 0);
            assert!(colors.insert(avatar.background));
        }
        assert_eq!(colors.len(), BACKGROUNDS.len());
    }

    #[test]
    fn every_character_fills_its_circle_with_three_distinct_faces() {
        let source = include_str!("../../../assets/avatars/agents.svg");
        let tree = raster::tree(source).unwrap();
        let (pixels, _) = raster::render(&tree, 1., [0; 4]).unwrap();
        let width = pixels.width as usize;
        let side = width / CHARACTER_COLUMNS;
        assert_eq!(pixels.height as usize, side * EXPRESSION_ROWS);
        let image = image::RgbaImage::from_raw(pixels.width, pixels.height, pixels.rgba).unwrap();
        let radius = side as f32 / 2.;
        const MIN_RADIUS_COVERAGE: f32 = 0.8;
        for column in 0..CHARACTER_COLUMNS {
            let mut faces = Vec::new();
            for row in 0..EXPRESSION_ROWS {
                let face =
                    image::imageops::crop_imm(&image, (column * side) as u32, (row * side) as u32, side as u32, side as u32).to_image();
                let extent = face
                    .enumerate_pixels()
                    .filter(|(_, _, pixel)| pixel[3] > 0)
                    .map(|(x, y, _)| (x as f32 - radius).hypot(y as f32 - radius))
                    .fold(0., f32::max);
                assert!(
                    (radius * MIN_RADIUS_COVERAGE..radius).contains(&extent),
                    "column {column}, row {row}, extent {extent}"
                );
                assert!(!faces.contains(&face), "duplicate expression in column {column}, row {row}");
                faces.push(face);
            }
        }
    }
}
