use super::*;

pub(super) fn has_speaker(speaker_id: u64, names: &[&str]) -> bool {
    names.get(speaker_id as usize).is_some_and(|name| !name.is_empty())
}

pub(super) fn available_speaker(saved_speaker: u64, names: &[&str]) -> u64 {
    if has_speaker(saved_speaker, names) {
        saved_speaker
    } else if saved_speaker >= FIRST_MALE_SPEAKER && has_speaker(FIRST_MALE_SPEAKER, names) {
        FIRST_MALE_SPEAKER
    } else {
        FIRST_FEMALE_SPEAKER
    }
}

pub(super) fn named_speakers(names: &[&str]) -> Vec<(SharedString, SharedString)> {
    names
        .iter()
        .enumerate()
        .filter(|(_, name)| !name.is_empty())
        .map(|(speaker_id, name)| option(speaker_id.to_string(), name.to_string()))
        .collect()
}

impl Voice {
    pub(super) fn speaker_picker(&self, settings: &Value, is_voice_ready: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let saved_speaker = settings["speaker"].as_u64().unwrap_or(FIRST_MALE_SPEAKER);
        let names: Vec<&str> = self
            .model
            .read(cx)
            .store
            .snapshot
            .pointer("/voice/kokoro/speakers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|name| name.as_str().unwrap_or_default())
            .collect();
        let is_kokoro = names.iter().any(|name| !name.is_empty());
        let speaker = if is_kokoro { available_speaker(saved_speaker, &names) } else { saved_speaker };
        let speakers = if is_kokoro {
            named_speakers(&names)
        } else {
            (0..SPEAKER_COUNT)
                .map(|speaker_id| {
                    let label = if speaker_id < FIRST_MALE_SPEAKER {
                        format!("{} {}", pick(locale, "Feminina", "Female"), speaker_id + 1)
                    } else {
                        format!("{} {}", pick(locale, "Masculina", "Male"), speaker_id - FIRST_MALE_SPEAKER + 1)
                    };
                    option(speaker_id.to_string(), label)
                })
                .collect()
        };
        let pick_speaker = ui::pick_handler(|view: &mut Self, selected_speaker: SharedString, window, cx| {
            view.update_voice_settings(json!({"speaker": selected_speaker.parse::<u64>().unwrap_or(0)}), window, cx);
        });
        let sample = ui::icon_action(
            "voice-sample",
            IconButtonLabel { name: "Play", label: pick(locale, "Ouvir", "Listen"), is_disabled: !is_voice_ready, theme: &theme },
            cx.listener(move |view, _, window, cx| {
                ui::run(&view.model, "voiceSample", json!({"speaker": speaker}), WindowScope { window, cx });
            }),
        );
        let controls = div().flex().items_center().gap(px(8.));
        let controls = if !is_kokoro {
            controls.child(ui::select(
                SelectOptions { id: "voice-speaker", options: speakers, selected_key: &speaker.to_string(), is_disabled: false },
                pick_speaker,
                cx,
            ))
        } else if speakers.len() == 1 {
            controls.child(speakers[0].1.clone())
        } else {
            controls.child(ui::segmented(
                SegmentSelection { id: "voice-speaker", options: speakers, selected_key: &speaker.to_string() },
                pick_speaker,
                cx,
            ))
        };
        controls.child(sample)
    }
}
