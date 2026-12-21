# Voice in CodeBun

**[Dictation](#dictation)** previews your words in the chat message field until you finish recording. **[Calls](#calls)** show live captions and wait for a pause before sending your words to the attendant.

The [voice diagram](voice.mmd) shows how both modes share the microphone and speech recognizer. See [timing](#timing) for preview and pause thresholds. The Rust window exchanges [JSON messages](../desktop/src/host/windows/native-link.ts) with the [Bun voice host](../desktop/src/host/voice/voice.ts) over standard input and output.

## Local speech

Select **Download Kokoro** in the voice setup dialog or **Settings → Voice**. The [installer](../src/adapters/voice/kokoro-installation.ts) downloads [Kokoro 82M v1.0 INT8](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) with eight voices and [eSpeak NG](https://github.com/echogarden-project/espeak-ng-emscripten) for pronunciation. Downloads are public and require no account. The speech package is about 109 MB. Shared components include the Sherpa runtime and the Parakeet speech recognizer. The installer reuses these components if present, verifies downloads with SHA-256 and generates a short local sample before enabling Kokoro. You can cancel and retry.

Speech runs offline. Brazilian Portuguese has three voices (Santa, Dora and Alex). English, Spanish and French are also available. Kokoro is the default engine for these languages. Settings shows the available voice names together, even before download. Select a name and use **Listen** after installation to preview it. The saved speaker number is preserved across languages. For other languages, CodeBun offers the Supertonic download automatically. An installed copy of Supertonic also takes over if Kokoro fails during synthesis.

[Speech pacing](../src/adapters/voice/voice-speech.ts) adjusts automatically for each phrase in calls, read-aloud playback and voice samples. Numbers and acronyms get a slower pace, questions and ellipses use a neutral pace, and ordinary conversation is slightly faster. Saved manual speed settings have no effect.

## Dictation

Press **Ctrl+M** to start or finish. Your words appear at the cursor in the message field. The [recording bar](../desktop/native/src/conversation/agent/voice.rs) shows the microphone level, elapsed time and recording controls. As the recognizer hears more, it can replace “review the screen” with “review the screenshot”.

```mermaid
sequenceDiagram
    participant UI as Rust window
    participant Host as Bun host
    participant Capture as Recorder
    participant STT as Sherpa-ONNX
    UI->>Host: dictationStart
    Host->>Capture: startDictation
    loop While speaking
        Capture->>STT: Recent audio
        STT-->>Capture: Tentative text and token times
        Capture->>Capture: Match overlapping words and revise the ending
        Capture-->>Host: onPreview
        Host-->>UI: dictationPreview
        UI->>UI: Preview at the cursor in the message field
    end
    opt Eligible pause
        Capture->>STT: Full segment
        STT-->>Capture: Confirmed text
        Capture-->>Host: onPiece
        Host-->>UI: dictationTextChunk
    end
    alt Finish recording
        UI->>Host: dictationStop
        Host->>Capture: stop
        Capture-->>Host: Remaining text
        Host-->>UI: Complete transcript
        UI->>UI: Replace the preview with editable text
    else Discard with Esc
        UI->>Host: dictationCancel
        Host->>Capture: cancel
        UI->>UI: Clear preview
    end
```

The [composer](../desktop/native/src/conversation/composer/extras/dictation.rs) inserts the result of `dictationStop` once. You can edit it before sending. Pressing **Esc** during recording leaves the draft unchanged.

With [prompt suggestions](interface.md#prompt-suggestions) enabled, CodeBun compares the latest dictated passage with your edits when you send the draft. After three consistent, similar substitutions of up to three words, the final transcript can use the corrected spelling in that project. The live preview still shows the recognizer’s words. Restore the original spelling before sending to revoke an automatic correction.

The local SQLite preferences store up to 500 short correction pairs and their counts per project. The correction dictionary stores no audio. Ambiguous replacements, broad rewrites and likely credentials are skipped.

## Calls

The [call panel](../desktop/native/src/conversation/agent/call.rs) displays your words through `callHearing` and the attendant’s reply through `callSpeech`. The call history receives `callTranscript` separately.

```mermaid
sequenceDiagram
    participant UI as Rust window
    participant Host as Bun host
    participant Audio as Local audio
    participant Agent as Attendant
    UI->>Host: callStart
    Host->>Agent: openCall
    Host->>Audio: Play greeting
    Host->>Audio: startDictation
    loop While speaking
        Audio-->>Host: onPreview or onPiece
        Host-->>UI: callHearing
        opt Long utterance
            Host->>Audio: Prepare a silent acknowledgment
        end
        opt Pause during a longer thought
            Audio-->>Host: onListeningPause
            Host->>Audio: Play a short hum while listening
        end
    end
    Audio-->>Host: onRecorded
    Audio-->>Host: Remaining text
    Host->>Host: Join confirmed text
    alt Explicit hang-up command
        Host->>Agent: closeCall
    else Standalone goodbye with no pending notice or call lookup
        Host->>Audio: Say goodbye locally
        Host->>Agent: closeCall after playback
    else Drawing request
        Host-->>UI: Open whiteboard
        Host->>Audio: Resume listening
    else Request for the attendant
        Host->>Agent: callTurn with full utterance
        opt Long request still waiting for a spoken answer
            Host->>Audio: Release one acknowledgment
        end
        loop While the attendant writes
            Agent-->>Host: Assistant text
            Host->>Audio: Prepare the next phrase
            Audio-->>Host: Playback progress
            Host-->>UI: callSpeech
        end
        Agent-->>Host: Final answer and whether to hang up
        Host->>Audio: Finish any remaining words
        alt Attendant requested end_call
            Host->>Agent: closeCall
        else Continue the call
            Host->>Audio: Resume listening
        end
    end
```

An explicit command such as “pode desligar” ends the call immediately. The [local farewell rules](../src/adapters/voice/voice-farewell.ts) also recognize standalone sign-offs such as “ah, então, pode terminar, tchau” in the final transcript. When no notice or call lookup is pending, the host records the exchange and speaks a short goodbye without another model turn. Questions, thanks alone, quoted goodbyes and mixed requests go to the attendant, which can use `end_call` after answering or handing off work. Interrupting the spoken goodbye keeps the line open. The main conversation continues, including any queued or running work.

For requests of at least 12 words, the host can prepare a [short spoken acknowledgment](../src/adapters/voice/voice-acknowledgment.ts) during recognition. It names two or three recognized topics in order of mention or uses a short conversational phrase. The host checks the wording against the final transcript and sends the full request to the attendant immediately. Acknowledgments are temporary captions and never enter the prompt or transcript. Both local responses use the configured speech language for Portuguese, English, Spanish, French and German.

Muting after speech closes the microphone and submits the words already captured. Transcription and playback continue with the microphone closed. Interrupt stops the current [voice turn](../src/application/call-session.ts) and clears queued audio.

The [reply player](../desktop/src/host/voice/call-reply.ts) listens to the attendant’s assistant text. It starts with a complete sentence, a long clause or the first group of words in a long unpunctuated answer. It can prepare the next clip during playback. If the engine only provides a final answer, playback starts when that answer arrives.

Short exchanges stay together for synthesis. Call speech slows slightly for short replies and phrases with pauses. Kokoro uses its own intonation. For Supertonic, [call intonation](../src/adapters/voice/voice-intonation.ts) gently raises the pitch at the end of questions and lowers it at the end of statements. The captions use the timing of the adjusted audio.

## Timing

| Stage | How it works |
| --- | --- |
| Speech detection | The [segmenter](../src/adapters/voice/voice-pcm.ts) reads 16 kHz mono audio in 20 ms frames. Five consecutive frames above the threshold signal speech. |
| Live preview | The [recorder](../src/adapters/voice/voice-dictation.ts) can request a revision after 600 ms of new audio. It processes one preview at a time. Recognition adds to the delay. |
| Long utterances | Each preview processes up to 8 seconds of audio. [Dictation](../src/adapters/voice/dictation-preview.ts) keeps earlier words and revises roughly the last 2 seconds of the previous preview. Call captions show the recent window. The final transcript uses the entire segment. |
| Segment boundary | A 400 ms pause can close a segment after 4 seconds of dictation or 1.5 seconds on a call. |
| Listening | After 1.8 seconds of speech or a detected hesitation, a pause of at least 360 ms can trigger a short hum once per turn. It stops when speech resumes. Short pause settings can leave too little time for the hum. |
| End of turn | The [default pause](../src/adapters/voice/voice-settings.ts) is 800 ms. A local preview ending in a hesitation such as “por exemplo…” or “let me think” can add 600 ms. Setting a pause explicitly in Voice settings or through `CODEBUN_VAD_SILENCE_MS` selects a fixed duration from 300 ms to 5 seconds. |
| Acknowledgment | Playback is eligible 420 ms after the final transcript. An answer ready before playback cancels the acknowledgment. Once playback begins, the answer can synthesize in parallel and plays next. |
| Processing | A soft pair of notes starts after 180 ms of transcription or waiting and repeats every 2 seconds. When an acknowledgment is scheduled or finishes, the next tone waits 2 seconds. The Tones switch and volume apply to both the hum and the processing signal. |

For dictation, `CODEBUN_STT_MIN_CHUNK_SECONDS` sets the minimum segment duration. If unset, CodeBun reads `CODEBUN_STT_PIECE_S`.

Both diagrams show the [local recognizer](../src/adapters/voice/voice-recognition.ts) with Parakeet loaded in memory. Custom commands, the OpenAI API and the Whisper CLI receive audio at finalization only. Live previews make no additional requests to those providers.
