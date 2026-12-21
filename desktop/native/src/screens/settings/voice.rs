use std::collections::HashMap;

use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::progress::Progress;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::agent::voice::{download_action, local_voice_model};
use super::ui;
use crate::design::i18n::{effort_label, pick};
use crate::host::model::Model;
use crate::design::theme::Theme;

const SPOKEN_LANGUAGES: [(&str, &str); 31] = [
    ("ar", "العربية"), ("bg", "Български"), ("cs", "Čeština"), ("da", "Dansk"), ("de", "Deutsch"), ("el", "Ελληνικά"),
    ("en", "English"), ("es", "Español"), ("et", "Eesti"), ("fi", "Suomi"), ("fr", "Français"), ("hi", "हिन्दी"),
    ("hr", "Hrvatski"), ("hu", "Magyar"), ("id", "Indonesia"), ("it", "Italiano"), ("ja", "日本語"), ("ko", "한국어"),
    ("lt", "Lietuvių"), ("lv", "Latviešu"), ("nl", "Nederlands"), ("pl", "Polski"), ("pt", "Português"), ("ro", "Română"),
    ("ru", "Русский"), ("sk", "Slovenčina"), ("sl", "Slovenščina"), ("sv", "Svenska"), ("tr", "Türkçe"), ("uk", "Українська"),
    ("vi", "Tiếng Việt"),
];

const LOW_SENSITIVITY_THRESHOLD: f64 = 0.012;
const NORMAL_SENSITIVITY_THRESHOLD: f64 = 0.004;
const HIGH_SENSITIVITY_THRESHOLD: f64 = 0.002;
const READS_AS_LOW_FROM: f64 = 0.008;
const READS_AS_HIGH_UP_TO: f64 = 0.003;
const SPEAKER_COUNT: u64 = 10;
const FIRST_FEMALE_SPEAKER: u64 = 0;
const FIRST_MALE_SPEAKER: u64 = 5;

fn sensitivity_level_name(value: f64) -> &'static str {
    if value >= READS_AS_LOW_FROM {
        "low"
    } else if value <= READS_AS_HIGH_UP_TO {
        "high"
    } else {
        "normal"
    }
}

fn option(value: impl Into<SharedString>, label: impl Into<SharedString>) -> (SharedString, SharedString) {
    (value.into(), label.into())
}

fn has_speaker(speaker_id: u64, names: &[&str]) -> bool {
    names.get(speaker_id as usize).is_some_and(|name| !name.is_empty())
}

fn available_speaker(saved_speaker: u64, names: &[&str]) -> u64 {
    if has_speaker(saved_speaker, names) {
        saved_speaker
    } else if saved_speaker >= FIRST_MALE_SPEAKER && has_speaker(FIRST_MALE_SPEAKER, names) {
        FIRST_MALE_SPEAKER
    } else {
        FIRST_FEMALE_SPEAKER
    }
}

fn named_speakers(names: &[&str]) -> Vec<(SharedString, SharedString)> {
    names.iter().enumerate()
        .filter(|(_, name)| !name.is_empty())
        .map(|(speaker_id, name)| option(speaker_id.to_string(), name.to_string()))
        .collect()
}

struct CallAgentSelection {
    label: String,
    engine: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    is_disabled: bool,
}

fn call_agent_label(
    selected_engine: Option<&str>,
    selected_model: Option<&str>,
    catalogue_model: Option<&Value>,
    connected_engines: &[(String, String)],
    locale: &str,
) -> String {
    let Some(engine_id) = selected_engine else { return pick(locale, "Automático", "Automatic").into() };
    let engine_name = connected_engines.iter()
        .find(|(connected_id, _)| connected_id == engine_id)
        .map_or(engine_id, |(_, name)| name);
    match selected_model {
        Some(model_id) => {
            let model_name = catalogue_model.and_then(|model| model["name"].as_str()).unwrap_or(model_id);
            format!("{engine_name} · {model_name}")
        }
        None => engine_name.to_owned(),
    }
}

pub struct Voice {
    model: Entity<Model>,
    settings: Option<Value>,
    catalogue: HashMap<String, Vec<Value>>,
    loaded_engines_key: String,
    _changes: Subscription,
}

impl Voice {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = ui::redraw(&model, cx);
        let mut this = Self { model, settings: None, catalogue: HashMap::new(), loaded_engines_key: String::new(), _changes };
        this.update_voice_settings(Value::Null, window, cx);
        this
    }

    fn update_voice_settings(&mut self, patch: Value, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(&self.model, "voiceSettings", patch, window, cx, |this, answer, window, cx| match answer {
            Ok(settings) if settings.is_object() => this.settings = Some(settings),
            Ok(_) => {}
            Err(error) => ui::toast_error(error, window, cx),
        });
    }

    fn load_models_once_per_engine_set(&mut self, engines: &[(String, String)], window: &mut Window, cx: &mut Context<Self>) {
        let key = engines.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(",");
        if key == self.loaded_engines_key {
            return;
        }
        self.loaded_engines_key = key;
        for (engine, _) in engines {
            self.read_model_catalogue(engine.clone(), false, window, cx);
        }
    }

    fn read_model_catalogue(&mut self, engine: String, refresh: bool, window: &mut Window, cx: &mut Context<Self>) {
        let input = json!({"engine": engine, "refresh": refresh});
        ui::request(&self.model, "callModels", input, window, cx, move |this, answer, window, cx| {
            if let Ok(Value::Array(models)) = answer {
                if models.is_empty() && !refresh {
                    this.read_model_catalogue(engine, true, window, cx);
                } else {
                    this.catalogue.insert(engine, models);
                }
            }
        });
    }

    fn set_agent(&mut self, engine: Option<&str>, model: Option<&str>, effort: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        let mut input = serde_json::Map::new();
        for (key, value) in [("engine", engine), ("model", model), ("effort", effort)] {
            if let Some(value) = value {
                input.insert(key.into(), value.into());
            }
        }
        ui::run(&self.model, "setCallAgent", Value::Object(input), window, cx);
    }

    fn agent_rows(&self, voice: &Value, connected: &[(String, String)], locale_code: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let agent = &voice["callAgent"];
        let read_agent_field = |key: &str| agent[key].as_str().map(str::to_owned);
        let (engine, model, effort) = (read_agent_field("engine"), read_agent_field("model"), read_agent_field("effort"));
        let is_on_call = voice.get("call").is_some_and(|call| !call.is_null());
        let is_disabled = is_on_call || voice["supported"] != true;
        let catalogue_model = engine.as_deref().and_then(|engine| {
            self.catalogue.get(engine).into_iter().flatten().find(|entry| entry["id"].as_str() == model.as_deref())
        });
        let agent_label = call_agent_label(engine.as_deref(), model.as_deref(), catalogue_model, connected, locale_code);
        let efforts: Vec<String> = catalogue_model.and_then(|entry| entry["efforts"].as_array()).into_iter().flatten()
            .filter_map(|effort| effort.as_str().map(str::to_owned)).collect();

        let selection = CallAgentSelection {
            label: agent_label,
            engine: engine.clone(),
            model: model.clone(),
            effort: effort.clone(),
            is_disabled,
        };
        let picker = self.call_agent_picker(selection, connected, locale_code, cx);
        let mut rows = div().flex().flex_col().child(ui::row(pick(locale_code, "Quem atende", "Who answers"), None, &theme).child(picker));
        if !efforts.is_empty() {
            let mut options = vec![option("", pick(locale_code, "Automático", "Automatic"))];
            options.extend(efforts.iter().map(|effort| option(effort.clone(), effort_label(effort, locale_code).to_owned())));
            let on_pick = ui::pick_handler(move |this: &mut Self, value: SharedString, window, cx| {
                this.set_agent(engine.as_deref(), model.as_deref(), (!value.is_empty()).then_some(value.as_ref()), window, cx);
            });
            rows = rows.child(ui::row(pick(locale_code, "Esforço", "Effort"), None, &theme)
                .child(ui::select("call-effort", options, effort.as_deref().unwrap_or(""), is_disabled, on_pick, cx)));
        }
        if is_on_call {
            rows = rows.child(div().px(px(12.)).py(px(8.)).child(ui::note(
                pick(locale_code, "Encerre a ligação para mudar quem atende a próxima.", "End the call to change who answers the next one."), &theme)));
        }
        rows
    }

    fn call_agent_picker(
        &self,
        selection: CallAgentSelection,
        connected_engines: &[(String, String)],
        locale: &str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let weak_view = cx.entity().downgrade();
        let catalogue = self.catalogue.clone();
        let engines = connected_engines.to_vec();
        let default_label = pick(locale, "Padrão do agente", "The agent's default");
        let automatic_label = pick(locale, "Automático", "Automatic");
        Button::new("call-agent")
            .small()
            .label(selection.label)
            .dropdown_caret(true)
            .disabled(selection.is_disabled)
            .dropdown_menu(move |menu: PopupMenu, _, _| {
                let agent_option = |label: String, engine: Option<String>, model: Option<String>| {
                    let is_selected = selection.engine == engine && selection.model == model;
                    let (weak_view, effort_to_keep) = (weak_view.clone(), selection.effort.clone());
                    PopupMenuItem::new(label).checked(is_selected).on_click(move |_, window, cx| {
                        let _ = weak_view.update(cx, |view, cx| {
                            view.set_agent(engine.as_deref(), model.as_deref(), effort_to_keep.as_deref(), window, cx);
                        });
                    })
                };
                let mut menu = menu.scrollable(true).max_h(px(360.)).min_w(px(240.))
                    .item(agent_option(automatic_label.into(), None, None));
                for (engine_id, engine_name) in &engines {
                    menu = menu.item(PopupMenuItem::separator()).item(PopupMenuItem::label(engine_name.clone()))
                        .item(agent_option(default_label.into(), Some(engine_id.clone()), None));
                    for model in catalogue.get(engine_id).into_iter().flatten() {
                        let model_id = model["id"].as_str().unwrap_or_default().to_owned();
                        let label = model["name"].as_str().unwrap_or(&model_id).to_owned();
                        menu = menu.item(agent_option(label, Some(engine_id.clone()), Some(model_id)));
                    }
                }
                menu
            })
    }

    fn setting_rows(&self, settings: &Value, is_voice_ready: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let detail = ui::segmented(
            "voice-detail",
            vec![option("short", pick(locale, "Curta", "Short")), option("normal", pick(locale, "Normal", "Normal"))],
            settings["detail"].as_str().unwrap_or("normal"),
            Self::choose_text_setting("detail"),
            cx,
        );
        let speaker = self.speaker_picker(settings, is_voice_ready, locale, cx);
        let language = self.spoken_language_picker(settings, locale, cx);
        let tones = self.tone_controls(settings, locale, &theme, cx);
        let sensitivity = self.sensitivity_picker(settings, locale, cx);
        let silence_seconds = settings["silenceMs"].as_f64().unwrap_or(800.) / 1000.;
        let pause = div().flex().items_center().gap(px(8.))
            .child(ui::stepper("voice-silence", silence_seconds, (0.3, 5., 0.1), locale, Self::change_number_setting("silenceMs", 1000.), cx))
            .child(div().text_color(theme.subtle).child("s"));

        div().flex().flex_col()
            .child(ui::row(pick(locale, "Detalhe da resposta", "Answer detail"), None, &theme).child(detail))
            .child(ui::row(pick(locale, "Voz", "Voice"), None, &theme).child(speaker))
            .child(ui::row(pick(locale, "Idioma falado", "Spoken language"), None, &theme).child(language))
            .child(ui::row(pick(locale, "Sinais sonoros", "Tones"), None, &theme).child(tones))
            .child(ui::row(pick(locale, "Sensibilidade do microfone", "Microphone sensitivity"), None, &theme).child(sensitivity))
            .child(ui::row(pick(locale, "Pausa para encerrar a fala", "Pause to end a turn"), None, &theme).child(pause))
    }

    fn choose_text_setting(setting_key: &'static str) -> ui::Pick<Self> {
        ui::pick_handler(move |view: &mut Self, selected_value: SharedString, window, cx| {
            view.update_voice_settings(json!({setting_key: selected_value.as_ref()}), window, cx);
        })
    }

    fn change_number_setting(setting_key: &'static str, scale: f64) -> ui::Change<Self> {
        std::rc::Rc::new(move |view: &mut Self, displayed_number, window, cx| {
            let stored_number = displayed_number * scale;
            let payload_value = if setting_key == "silenceMs" {
                json!(stored_number.round() as i64)
            } else {
                json!(stored_number)
            };
            view.update_voice_settings(json!({setting_key: payload_value}), window, cx);
        })
    }

    fn speaker_picker(&self, settings: &Value, is_voice_ready: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let saved_speaker = settings["speaker"].as_u64().unwrap_or(FIRST_MALE_SPEAKER);
        let names: Vec<&str> = self.model.read(cx).store.snapshot.pointer("/voice/kokoro/speakers")
            .and_then(Value::as_array).into_iter().flatten()
            .map(|name| name.as_str().unwrap_or_default()).collect();
        let is_kokoro = names.iter().any(|name| !name.is_empty());
        let speaker = if is_kokoro { available_speaker(saved_speaker, &names) } else { saved_speaker };
        let speakers = if is_kokoro {
            named_speakers(&names)
        } else {
            (0..SPEAKER_COUNT).map(|speaker_id| {
                let label = if speaker_id < FIRST_MALE_SPEAKER {
                    format!("{} {}", pick(locale, "Feminina", "Female"), speaker_id + 1)
                } else {
                    format!("{} {}", pick(locale, "Masculina", "Male"), speaker_id - FIRST_MALE_SPEAKER + 1)
                };
                option(speaker_id.to_string(), label)
            }).collect()
        };
        let pick_speaker = ui::pick_handler(|view: &mut Self, selected_speaker: SharedString, window, cx| {
            view.update_voice_settings(json!({"speaker": selected_speaker.parse::<u64>().unwrap_or(0)}), window, cx);
        });
        let sample = ui::icon_action(
            "voice-sample", "Play", pick(locale, "Ouvir", "Listen"), !is_voice_ready, &theme,
            cx.listener(move |view, _, window, cx| {
                ui::run(&view.model, "voiceSample", json!({"speaker": speaker}), window, cx);
            }),
        );
        let controls = div().flex().items_center().gap(px(8.));
        let controls = if !is_kokoro {
            controls.child(ui::select("voice-speaker", speakers, &speaker.to_string(), false, pick_speaker, cx))
        } else if speakers.len() == 1 {
            controls.child(speakers[0].1.clone())
        } else {
            controls.child(ui::segmented("voice-speaker", speakers, &speaker.to_string(), pick_speaker, cx))
        };
        controls.child(sample)
    }

    fn spoken_language_picker(&self, settings: &Value, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let mut languages = vec![option("auto", pick(locale, "Idioma da interface", "Interface language"))];
        languages.extend(SPOKEN_LANGUAGES.iter().map(|(code, name)| option(*code, *name)));
        ui::select("voice-language", languages, settings["language"].as_str().unwrap_or("auto"), false, Self::choose_text_setting("language"), cx)
    }

    fn tone_controls(&self, settings: &Value, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let are_tones_enabled = settings["tones"] == true;
        let volume_percent = (settings["toneLevel"].as_f64().unwrap_or(0.) * 100.).round();
        div().flex().items_center().gap(px(12.))
            .when(are_tones_enabled, |controls| controls.child(
                div().flex().items_center().gap(px(8.))
                    .child(ui::stepper("voice-tone", volume_percent, (1., 100., 1.), locale, Self::change_number_setting("toneLevel", 0.01), cx))
                    .child(div().text_color(theme.subtle).child("%")),
            ))
            .child(Switch::new("voice-tones").checked(are_tones_enabled)
                .on_click(cx.listener(|view, are_enabled: &bool, window, cx| {
                    view.update_voice_settings(json!({"tones": are_enabled}), window, cx);
                })))
    }

    fn sensitivity_picker(&self, settings: &Value, locale: &str, cx: &mut Context<Self>) -> Div {
        let choose_threshold = ui::pick_handler(|view: &mut Self, selected_level: SharedString, window, cx| {
            let threshold = match selected_level.as_ref() {
                "low" => LOW_SENSITIVITY_THRESHOLD,
                "high" => HIGH_SENSITIVITY_THRESHOLD,
                _ => NORMAL_SENSITIVITY_THRESHOLD,
            };
            view.update_voice_settings(json!({"sensitivity": threshold}), window, cx);
        });
        let threshold = settings["sensitivity"].as_f64().unwrap_or(NORMAL_SENSITIVITY_THRESHOLD);
        ui::segmented(
            "voice-sensitivity",
            vec![
                option("low", pick(locale, "Baixa", "Low")),
                option("normal", pick(locale, "Normal", "Normal")),
                option("high", pick(locale, "Alta", "High")),
            ],
            sensitivity_level_name(threshold),
            choose_threshold,
            cx,
        )
    }
}

impl Voice {
    fn local_voice_status(&self, voice: &Value, locale: &str, theme: &Theme) -> Div {
        let supported = voice["supported"] == true;
        let installed = voice["installed"] == true;
        let progress = voice["installing"].as_f64();
        let description = supported.then(|| local_voice_model(voice).into());
        let mut row = ui::row(pick(locale, "Voz local", "Local voice"), description, theme).border_b_0();
        if let Some(fraction) = progress {
            let label = pick(locale, "Baixando a voz", "Downloading the voice");
            row = row.child(ui::note(format!("{label} · {:.0}%", fraction * 100.), theme));
        } else if !supported {
            row = row.child(ui::badge(pick(locale, "A voz local não tem versão para este sistema", "Local voice has no build for this system"), theme.muted, theme));
        } else if installed {
            row = row.child(ui::badge(pick(locale, "Instalado", "Installed"), theme.success, theme));
        } else {
            row = row.child(ui::info_hint("voice-private", pick(locale,
                "Reconhecimento e fala rodam neste computador: nada do que você diz sai daqui.",
                "Recognition and speech run on this computer: nothing you say leaves it."), theme));
        }
        row.children(download_action(&self.model, voice, locale))
            .children(progress.map(|fraction| Progress::new("voice-download").value(fraction as f32 * 100.)))
    }
}

impl Render for Voice {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let locale_code = locale.as_str();
        let voice = store.snapshot["voice"].clone();
        let connected: Vec<(String, String)> = store.snapshot["plugins"].as_array().into_iter().flatten()
            .filter(|plugin| plugin["connected"] == true)
            .map(|plugin| (plugin["id"].as_str().unwrap_or_default().to_owned(), plugin["name"].as_str().unwrap_or_default().to_owned()))
            .collect();
        self.load_models_once_per_engine_set(&connected, window, cx);

        let supported = voice["supported"] == true;
        let installed = voice["installed"] == true;
        let ready = supported && installed;

        let mut panel = ui::panel(&theme).child(self.agent_rows(&voice, &connected, locale_code, cx));
        if let Some(settings) = self.settings.clone() {
            panel = panel.child(self.setting_rows(&settings, ready, locale_code, cx));
        }
        panel.child(self.local_voice_status(&voice, locale_code, &theme))
    }
}

#[cfg(test)]
mod tests {
    use super::{available_speaker, named_speakers, sensitivity_level_name};

    #[test]
    fn missing_speakers_fall_back_to_the_same_gender_when_it_exists() {
        let portuguese = ["Dora", "", "", "", "", "Santa", "Alex", "", "", ""];
        assert_eq!([0, 6, 2, 8].map(|saved| available_speaker(saved, &portuguese)), [0, 6, 0, 5]);
        let female_only = ["Heart", "", "", "", "", "", "", "", "", ""];
        assert_eq!(available_speaker(7, &female_only), 0);
        let shown: Vec<String> = named_speakers(&portuguese).iter().map(|(id, name)| format!("{id}:{name}")).collect();
        assert_eq!(shown, ["0:Dora", "5:Santa", "6:Alex"]);
    }

    #[test]
    fn sensitivity_thresholds_map_to_low_normal_and_high() {
        assert_eq!([0.012, 0.004, 0.002, 0.008, 0.003].map(sensitivity_level_name), ["low", "normal", "high", "low", "high"]);
    }
}
