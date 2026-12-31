use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::frames::{FrameCycle, FrameUpdate};
use super::input::{InputQueue, PointerPress, SCREEN_HEIGHT, SCREEN_WIDTH, ScreenMapping};
use super::state::{ScreenState, choose_screen, read_screens, should_move_keyboard};
use crate::conversation::chat::browser::bgra_frame;
use crate::design::theme::Theme;
use crate::host::model::{Model, ModelEvent};
use crate::design::format::now_in_milliseconds;

const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(80);
const UNAVAILABLE_RETRY_INTERVAL: Duration = Duration::from_millis(500);
pub(super) const ANSWER_ARMING_DELAY: Duration = Duration::from_millis(600);

pub(crate) struct AutopilotView {
    pub(super) model: Entity<Model>,
    pub(super) frames: FrameCycle,
    pub(super) image: Option<Arc<RenderImage>>,
    pub(super) screen: Size<f32>,
    pub(super) mapping: Option<ScreenMapping>,
    pub(super) press: Option<PointerPress>,
    pub(super) inputs: InputQueue,
    pub(super) focus: FocusHandle,
    pub(super) screens: Vec<ScreenState>,
    pub(super) state: Option<ScreenState>,
    pub(super) answering: Option<String>,
    pub(super) permission_menu_open: bool,
    pub(super) armed_request: Option<(String, Instant)>,
    pub(super) is_changing_control: bool,
    is_shown: bool,
    is_window_visible: bool,
    frame_loop: Option<Task<()>>,
    _subscriptions: [Subscription; 2],
}

impl AutopilotView {
    pub(crate) fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let changes = cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot || changed.ui) {
                this.follow_snapshot(window, cx);
            }
        });
        let this = cx.entity().downgrade();
        let visibility = window.observe_window_visibility(move |visibility, _, cx| {
            let _ = this.update(cx, |this, cx| {
                this.is_window_visible = visibility.is_visible();
                this.sync_frame_loop(cx);
            });
        });
        let mut this = Self {
            model,
            frames: FrameCycle::default(),
            image: None,
            screen: size(SCREEN_WIDTH, SCREEN_HEIGHT),
            mapping: None,
            press: None,
            inputs: InputQueue::default(),
            focus: cx.focus_handle(),
            screens: Vec::new(),
            state: None,
            answering: None,
            permission_menu_open: false,
            armed_request: None,
            is_changing_control: false,
            is_shown: false,
            is_window_visible: window.is_visible(),
            frame_loop: None,
            _subscriptions: [changes, visibility],
        };
        this.follow_snapshot(window, cx);
        this
    }

    pub(super) fn locale(&self, cx: &App) -> String {
        self.model.read(cx).store.locale().to_owned()
    }

    fn follow_snapshot(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let conversation = store.conversation_id().unwrap_or_default();
        let panel = store.ui.autopilot.as_ref().filter(|_| store.ui.view == "agent");
        let wanted = panel.map(|panel| panel.screen_id.clone());
        self.is_shown = panel.is_some();
        let screens = if self.is_shown { read_screens(&store.snapshot, conversation) } else { Vec::new() };
        if screens != self.screens {
            self.screens = screens;
            cx.notify();
        }
        self.show_chosen(wanted.as_deref(), window, cx);
    }

    pub(crate) fn chosen_screen(&self) -> Option<String> {
        self.state.as_ref().map(|state| state.id.clone())
    }

    fn show_chosen(&mut self, wanted: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        let was_controlling = self.is_person_in_control();
        let did_change_screen = self.replace_state(wanted, cx);
        self.arm_shown_request(cx);
        let is_chosen_by_person = wanted.is_some() && self.state.as_ref().map(|state| state.id.as_str()) == wanted;
        if did_change_screen && !is_chosen_by_person && self.focus.is_focused(window) {
            window.blur(cx);
        }
        if !self.is_person_in_control() {
            self.inputs.discard();
            self.press = None;
        } else if self.is_shown && should_move_keyboard(is_chosen_by_person, did_change_screen, was_controlling) {
            window.focus(&self.focus, cx);
        }
        self.sync_frame_loop(cx);
    }

    fn replace_state(&mut self, wanted: Option<&str>, cx: &mut Context<Self>) -> bool {
        let state = choose_screen(&self.screens, wanted).cloned();
        let did_change_screen = state.as_ref().map(|state| &state.id) != self.state.as_ref().map(|state| &state.id);
        if did_change_screen {
            self.forget_screen(cx);
        }
        if state != self.state {
            self.state = state;
            cx.notify();
        }
        did_change_screen
    }

    pub(super) fn is_person_in_control(&self) -> bool {
        self.state.as_ref().is_some_and(|state| state.is_person_in_control)
    }

    fn arm_shown_request(&mut self, cx: &mut Context<Self>) {
        let shown_state = self.state.as_ref().filter(|_| self.is_shown);
        let request = shown_state.and_then(|state| state.permission.as_ref()).map(|permission| permission.id.clone());
        let armed = self.armed_request.as_ref().map(|(id, _)| id);
        if request.as_ref() == armed {
            return;
        }
        self.answering = None;
        self.permission_menu_open = false;
        let is_new = request.is_some();
        self.armed_request = request.map(|id| (id, Instant::now()));
        if is_new {
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(ANSWER_ARMING_DELAY).await;
                let _ = this.update(cx, |_, cx| cx.notify());
            })
            .detach();
        }
    }

    fn forget_screen(&mut self, cx: &mut Context<Self>) {
        self.frame_loop = None;
        self.is_changing_control = false;
        self.frames.forget_frames();
        self.inputs.discard();
        self.mapping = None;
        self.press = None;
        self.screen = size(SCREEN_WIDTH, SCREEN_HEIGHT);
        if let Some(old) = self.image.take() {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
    }

    fn wants_frames(&self) -> bool {
        self.is_shown && self.is_window_visible && self.state.is_some()
    }

    fn sync_frame_loop(&mut self, cx: &mut Context<Self>) {
        if !self.wants_frames() {
            if self.frame_loop.take().is_some() {
                self.frames.abandon_request();
            }
            return;
        }
        if self.frame_loop.is_none() {
            self.frame_loop = Some(cx.spawn(async move |this, cx| request_frames(this, cx).await));
        }
    }

    fn next_frame_request(&mut self, cx: &mut Context<Self>) -> Option<Task<Result<Value, String>>> {
        let screen_id = self.chosen_screen()?;
        let after = self.frames.begin_request(self.wants_frames())?;
        let mut input = json!({ "screenId": screen_id });
        if let Some(after) = after {
            input["after"] = after.into();
        }
        Some(self.model.read(cx).call("autopilotFrame", input, cx))
    }

    fn show_frame(&mut self, frame: Arc<RenderImage>, screen: Size<f32>, cx: &mut Context<Self>) {
        self.screen = screen;
        if let Some(old) = self.image.replace(frame) {
            cx.defer(move |cx| cx.drop_image(old, None));
        }
        cx.notify();
    }

    fn status_text(&self, cx: &App) -> Option<String> {
        self.state.as_ref().map(|state| state.status(now_in_milliseconds()).label(&self.locale(cx)))
    }

    pub(super) fn call_host(&mut self, command: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call(command, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.is_changing_control = false;
                if let Err(error) = answer {
                    this.answering = None;
                    crate::shell::toast_error(error, window, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn change_control(&mut self, action: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_changing_control && action != "stop" {
            return;
        }
        let Some(screen_id) = self.chosen_screen() else { return };
        self.is_changing_control = true;
        let input = json!({ "screenId": screen_id, "action": action });
        self.call_host("autopilotSet", input, window, cx);
        cx.notify();
    }

    pub(super) fn answer_request(&mut self, decision: super::permission::Decision, window: &mut Window, cx: &mut Context<Self>) {
        use super::permission::Decision;
        let allow = decision != Decision::Deny;
        let Some((id, since)) = self.armed_request.clone() else { return };
        if self.answering.is_some() || (allow && since.elapsed() < ANSWER_ARMING_DELAY) {
            return;
        }
        let answer = if let Decision::Enable(choice) = decision {
            if !self.permission_menu_open || !self.permission_choices().contains(&choice) {
                return;
            }
            choice.answer(&id)
        } else {
            json!({ "id": id, "allow": allow })
        };
        self.permission_menu_open = false;
        self.answering = Some(id);
        self.call_host("autopilotAnswer", answer, window, cx);
        cx.notify();
    }

    pub(super) fn send_input(&mut self, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        if !self.is_person_in_control() {
            return;
        }
        self.inputs.push(input);
        self.send_next_input(window, cx);
    }

    fn send_next_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(screen_id) = self.chosen_screen() else { return };
        let Some(input) = self.inputs.take_next() else { return };
        let request = json!({ "screenId": screen_id, "input": input });
        let answer = self.model.read(cx).call("autopilotInput", request, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if let Err(error) = answer {
                    this.inputs.discard();
                    crate::shell::toast_error(error, window, cx);
                }
                this.inputs.finish_sending();
                this.send_next_input(window, cx);
            });
        })
        .detach();
    }
}

async fn request_frames(this: WeakEntity<AutopilotView>, cx: &mut AsyncApp) {
    let mut shown_status = None;
    loop {
        let Ok(request) = this.update(cx, |this, cx| this.next_frame_request(cx)) else { return };
        let mut pause = MIN_REQUEST_INTERVAL;
        if let Some(request) = request {
            let answer = request.await.unwrap_or_default();
            let Ok(update) = this.update(cx, |this, _| this.frames.receive(&answer)) else { return };
            match update {
                FrameUpdate::New { jpeg, width, height } => {
                    let decoded = cx.background_executor().spawn(async move { bgra_frame(&jpeg) }).await;
                    let shown = decoded.map(|frame| this.update(cx, |this, cx| this.show_frame(frame, size(width, height), cx)));
                    if matches!(shown, Some(Err(_))) {
                        return;
                    }
                }
                FrameUpdate::Unchanged => {}
                FrameUpdate::Unavailable => pause = UNAVAILABLE_RETRY_INTERVAL,
            }
        }
        let refreshed = this.update(cx, |this, cx| {
            let status = this.status_text(cx);
            if status != shown_status {
                shown_status = status;
                cx.notify();
            }
        });
        if refreshed.is_err() {
            return;
        }
        cx.background_executor().timer(pause).await;
    }
}

impl Render for AutopilotView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale(cx);
        let Some(state) = self.state.clone() else { return div() };
        div()
            .size_full()
            .flex()
            .flex_col()
            .children(self.screen_switcher(&locale, &theme, cx))
            .child(self.header(&state, &locale, &theme))
            .child(self.stage(cx))
            .children(self.request_card(cx))
            .when(state.is_person_in_control, |column| column.child(self.control_guide(&state, &locale, &theme)))
            .child(self.actions(&state, &locale, &theme, cx))
    }
}
