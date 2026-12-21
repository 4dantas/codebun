import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { t } from "../src/i18n/core";
import { callAcknowledgment } from "../src/adapters/voice/voice-acknowledgment";
import { isCallFarewell, isHangupCommand } from "../src/adapters/voice/voice-farewell";
import {
  createVoiceAudio,
  installParts,
  recognitionText,
  recognitionAudio,
  recorderCommands,
  loudness,
  Segmenter,
  speak,
  speakable,
  speechPieces,
  startDictation,
  stopRecognition,
  stopSpeechEngine,
  transcribe,
  stripNoiseMarkers,
  spokenLanguage,
  voiceSetting,
  voiceSettings,
  voiceInstalled,
  voiceSupported,
  warmRecognition,
  warmSpeech,
  wav,
  type SpeechPiece,
} from "../src/adapters/voice/voice";
import { wavLoudnessEnvelope } from "../src/adapters/voice/voice-pcm";
import { endsInHesitation } from "../src/adapters/voice/voice-dictation";
import { shapeCallIntonation } from "../src/adapters/voice/voice-intonation";
import { callSpeechPieces, readyToSpeak } from "../src/adapters/voice/voice-speech-text";
import { fixture, until } from "./helpers";

const tone = (amplitude: number) => {
  const frame = Buffer.alloc(640);
  for (let index = 0; index < 320; index++)
    frame.writeInt16LE(
      Math.round(amplitude * 32767 * Math.sin((index / 16000) * 2 * Math.PI * 440)),
      index * 2,
    );
  return loudness(frame);
};

test("a turn ends after speech followed by silence, not on a click or on silence alone", () => {
  const quiet = tone(0.002);
  const speech = tone(0.2);
  const silent = new Segmenter(0.012, 400);
  for (let frame = 0; frame < 200; frame++) expect(silent.push(quiet)).toBe(false);
  expect(silent.heard).toBe(false);

  const click = new Segmenter(0.012, 400);
  click.push(speech);
  click.push(speech);
  for (let frame = 0; frame < 50; frame++) expect(click.push(quiet)).toBe(false);

  const turn = new Segmenter(0.012, 400);
  for (let frame = 0; frame < 10; frame++) turn.push(quiet);
  for (let frame = 0; frame < 30; frame++) expect(turn.push(speech)).toBe(false);
  expect(turn.heard).toBe(true);
  for (let frame = 0; frame < 10; frame++) expect(turn.push(quiet)).toBe(false);
  for (let frame = 0; frame < 10; frame++) turn.push(speech);
  const silenceDecisions = Array.from({ length: 20 }, () => turn.push(quiet));
  expect(silenceDecisions.indexOf(true)).toBe(19);
});

test.skipIf(process.platform === "win32")(
  "dictation signals quiet speech once, after the segmenter recognizes it",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-voice-test-"));
    const saved = {
      path: process.env.PATH,
      command: process.env.CODEBUN_STT_COMMAND,
    };
    let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
    try {
      const pcm = Buffer.alloc(640 * 20);
      for (let index = 0; index < pcm.length / 2; index++)
        pcm.writeInt16LE(
          Math.round(
            0.019 * 32767 * Math.sin((index / 16000) * 2 * Math.PI * 440),
          ),
          index * 2,
        );
      expect(Math.min(1, Math.sqrt(loudness(pcm)) * 2.5)).toBeLessThan(0.3);
      await writeFile(join(directory, "pcm"), pcm);
      await writeFile(
        join(directory, "pw-record"),
        `#!${process.execPath}\nimport { existsSync, readFileSync } from "node:fs";
process.stdout.write(Buffer.alloc(640));
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(join(directory, "go"))})) return;
  clearInterval(timer);
  process.stdout.write(readFileSync(${JSON.stringify(join(directory, "pcm"))}));
  setInterval(() => {}, 1000);
}, 10);
`,
      );
      await chmod(join(directory, "pw-record"), 0o755);
      process.env.PATH = directory;
      process.env.CODEBUN_STT_COMMAND = "unused-test-recognizer";
      let speech = 0;
      const levels: number[] = [];
      dictation = await startDictation({
        onSpeech: () => speech++,
        onLevel: (level) => levels.push(level),
      });
      expect(speech).toBe(0);
      await writeFile(join(directory, "go"), "");
      await until(() => speech === 1);
      expect(speech).toBe(1);
      expect(levels.every((level) => level < 0.3)).toBe(true);
      dictation.cancel();
      expect(await dictation.text).toBe("");
      expect(speech).toBe(1);
    } finally {
      dictation?.cancel();
      if (saved.path === undefined) delete process.env.PATH;
      else process.env.PATH = saved.path;
      if (saved.command === undefined) delete process.env.CODEBUN_STT_COMMAND;
      else process.env.CODEBUN_STT_COMMAND = saved.command;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("quiet call speech is detected and sub-threshold input cannot poison later words", () => {
  const quiet = new Segmenter(undefined, 300);
  for (let frame = 0; frame < 20; frame++) quiet.push(tone(0.008));
  expect(quiet.heard).toBe(true);
  expect(Array.from({ length: 15 }, () => quiet.push(0)).at(-1)).toBe(true);

  const turn = new Segmenter(0.012, 300);
  turn.push(0.011);
  for (let frame = 0; frame < 20; frame++) turn.push(0.02);
  expect(turn.heard).toBe(true);
  expect(Array.from({ length: 15 }, () => turn.push(0)).at(-1)).toBe(true);
});

test("ASR gain lifts quiet PCM within a bound and preserves silence and already loud samples", () => {
  const quiet = Buffer.alloc(8);
  [-100, 100, -200, 200].forEach((value, index) => quiet.writeInt16LE(value, index * 2));
  const lifted = recognitionAudio(quiet);
  expect(loudness(lifted)).toBeCloseTo(loudness(quiet) * 8, 4);
  expect(quiet.readInt16LE(0)).toBe(-100);
  const silence = Buffer.alloc(640);
  expect(recognitionAudio(silence)).toEqual(silence);
  const loud = Buffer.alloc(4);
  loud.writeInt16LE(-32768, 0);
  loud.writeInt16LE(32767, 2);
  expect(recognitionAudio(loud)).toEqual(loud);
});

async function captureFixture(pcm: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-capture-test-"));
  const keys = ["PATH", "CODEBUN_STT_COMMAND", "CODEBUN_VAD_THRESHOLD", "CODEBUN_VAD_SILENCE_MS", "CODEBUN_STT", "CODEBUN_VOICE_DIR"];
  const saved = keys.map((key) => process.env[key]);
  const captured = join(directory, "captured.wav");
  const recorder = join(directory, "pw-record");
  await writeFile(join(directory, "pcm"), pcm);
  await writeFile(recorder, `#!${process.execPath}
import { existsSync, readFileSync, unlinkSync } from "node:fs";
process.stdout.write(Buffer.alloc(640));
setInterval(() => {
  if (!existsSync(${JSON.stringify(join(directory, "go"))})) return;
  unlinkSync(${JSON.stringify(join(directory, "go"))});
  const pcm = readFileSync(${JSON.stringify(join(directory, "pcm"))});
  process.stdout.write(pcm.subarray(0, 13));
  setTimeout(() => process.stdout.write(pcm.subarray(13), () => {
    setTimeout(() => process.stdout.write(Buffer.alloc(640)), 150);
  }), 120);
}, 10);
setInterval(() => {}, 1000);
`);
  await chmod(recorder, 0o755);
  const recognizerScriptPath = join(directory, "stt.js");
  await writeFile(recognizerScriptPath, `import { copyFileSync } from "node:fs";
copyFileSync(process.argv.at(-1), ${JSON.stringify(captured)});
console.log("fala baixa");`);
  process.env.PATH = directory;
  process.env.CODEBUN_STT_COMMAND = `'${process.execPath}' '${recognizerScriptPath}'`;
  delete process.env.CODEBUN_VAD_THRESHOLD;
  process.env.CODEBUN_VAD_SILENCE_MS = "300";
  return {
    directory, captured, recorder,
    async go(nextSamples?: Buffer) {
      if (nextSamples) await writeFile(join(directory, "pcm"), nextSamples);
      await writeFile(join(directory, "go"), "");
    },
    async cleanup() {
      keys.forEach((key, index) => {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const pcmTone = (amplitude: number, frames: number) => {
  const pcm = Buffer.alloc(640 * frames);
  for (let index = 0; index < pcm.length / 2; index++)
    pcm.writeInt16LE(Math.round(amplitude * 32767 * Math.sin(index / 16000 * 2 * Math.PI * 440)), index * 2);
  return pcm;
};

test("a recent hesitation allows another breath while a resumed sentence restores the normal pause", () => {
  expect(endsInHesitation("Então, por exemplo...")).toBe(true);
  expect(endsInHesitation("Eu queria")).toBe(true);
  expect(endsInHesitation("Eu queria testar.")).toBe(false);
  const turn = new Segmenter(0.01, 800);
  for (let frame = 0; frame < 40; frame++) turn.push(0.1);
  turn.expectContinuation();
  for (let frame = 0; frame < 45; frame++) expect(turn.push(0)).toBe(false);
  expect(turn.isListeningPause).toBe(true);
  for (let frame = 0; frame < 30; frame++) turn.push(0.1);
  expect(turn.isListeningPause).toBe(false);
  for (let frame = 0; frame < 20; frame++) turn.push(0);
  turn.push(0.2);
  expect(Array.from({ length: 20 }, () => turn.push(0)).indexOf(true)).toBe(19);
});

test.skipIf(process.platform === "win32")("a call acknowledges a pause once and keeps recording the next words", async () => {
  const capture = await captureFixture(Buffer.concat([pcmTone(0.08, 110), Buffer.alloc(640 * 19)]));
  const events: string[] = [];
  let recording: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    process.env.CODEBUN_VAD_SILENCE_MS = "800";
    recording = await startDictation({
      untilSilence: true,
      onListeningPause: () => events.push("pause"),
      onSpeechResumed: () => events.push("resumed"),
      onRecorded: () => events.push("recorded"),
    });
    await capture.go();
    await until(() => events.length === 1);
    expect(events).toEqual(["pause"]);
    await capture.go(pcmTone(0.1, 25));
    await until(() => events.length === 2);
    await capture.go(Buffer.alloc(640 * 19));
    await Bun.sleep(220);
    expect(events).toEqual(["pause", "resumed"]);
    await capture.go(Buffer.alloc(640 * 25));
    expect(await recording.text).toBe("fala baixa");
    expect(events).toEqual(["pause", "resumed", "recorded"]);
  } finally {
    recording?.cancel();
    await capture.cleanup();
  }
});

test("call speech waits for stable clauses and preserves questions, decimals and abbreviations", () => {
  expect(readyToSpeak("A revisão acabou. Você quer")).toBe("A revisão acabou.");
  expect(readyToSpeak("A versão é 3.")).toBe("");
  expect(readyToSpeak("Vamos chamar a Dra.")).toBe("");
  expect(readyToSpeak("Veja [a documentação.")).toBe("");
  expect(readyToSpeak("Confira. ```texto.")).toBe("Confira.");
  expect(callSpeechPieces("O Dr. Silva já instalou a versão 3.5. Ficou bom?")).toEqual([
    "O Dr. Silva já instalou a versão 3.5.", "Ficou bom?",
  ]);
  const clause = "Já atualizei as duas partes da aplicação,";
  expect(readyToSpeak(clause + " mas")).toBe(clause);
  const opening = "Já atualizei as duas partes da aplicação";
  expect(readyToSpeak(opening + " e agora estou conferindo os testes no servidor")).toBe(opening);
});

test("call intonation raises the final pitch of questions and lowers statements before trailing silence", () => {
  const silence = Buffer.alloc(640 * 10);
  const samples = pcmTone(0.25, 50);
  const recording = wav(Buffer.concat([samples, silence]));
  const rising = shapeCallIntonation(recording, "Tudo certo?");
  const falling = shapeCallIntonation(recording, "Tudo certo.");
  const countEndingCycles = (wave: Buffer) => {
    const voiced = wave.subarray(-silence.length - 3200, -silence.length);
    let cycles = 0;
    for (let offset = 2; offset < voiced.length; offset += 2)
      if (voiced.readInt16LE(offset - 2) < 0 && voiced.readInt16LE(offset) >= 0) cycles++;
    return cycles;
  };
  expect(countEndingCycles(rising)).toBeGreaterThan(countEndingCycles(recording));
  expect(countEndingCycles(falling)).toBeLessThan(countEndingCycles(recording));
  for (const wave of [rising, falling]) {
    expect(wave.subarray(44, 16044)).toEqual(samples.subarray(0, 16000));
    expect(wave.subarray(-silence.length)).toEqual(silence);
    expect(wavLoudnessEnvelope(wave, 50)?.durationMs).toBeCloseTo((wave.length - 44) / 32);
  }
  expect(shapeCallIntonation(recording, "Uma pausa,")).toBe(recording);
  expect(shapeCallIntonation(silence, "Teste?")).toBe(silence);
});

test.skipIf(process.platform === "win32")("manual dictation sends low speech below VAD to ASR, preserving split PCM samples", async () => {
  const pcm = pcmTone(0.001, 10);
  const audioCapture = await captureFixture(pcm);
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    let speech = 0;
    let recorded = 0;
    const levels: number[] = [];
    dictation = await startDictation({ onSpeech: () => speech++, onRecorded: () => recorded++, onLevel: (level) => levels.push(level) });
    await audioCapture.go();
    await until(() => levels.some((level) => level > 0));
    expect(speech).toBe(0);
    expect(await dictation.stop()).toBe("fala baixa");
    expect(recorded).toBe(1);
    const file = await readFile(audioCapture.captured);
    expect(file.readUInt32LE(40)).toBe(pcm.length + 640);
    expect(file.subarray(44 + 640).equals(recognitionAudio(pcm))).toBe(true);
    expect(levels.at(-1)).toBe(0);
  } finally { dictation?.cancel(); await audioCapture.cleanup(); }
});

async function localCaptureFixture(pcm: Buffer, transcripts: string[] = []) {
  const capture = await captureFixture(pcm);
  delete process.env.CODEBUN_STT_COMMAND;
  delete process.env.CODEBUN_STT;
  const voice = join(capture.directory, "voice");
  process.env.CODEBUN_VOICE_DIR = voice;
  for (const folder of ["runtime/bin", "stt", "tts"]) await mkdir(join(voice, folder), { recursive: true });
  for (const file of ["runtime/bin/sherpa-onnx-offline", "stt/encoder.int8.onnx", "tts/vocoder.int8.onnx"])
    await writeFile(join(voice, file), "");
  const log = join(capture.directory, "pieces");
  const warmRecognizerScriptPath = join(capture.directory, "loaded.js");
  await writeFile(warmRecognizerScriptPath, `import { appendFileSync, existsSync, statSync } from "node:fs";
let count = 0;
const transcripts = ${JSON.stringify(transcripts)};
for await (const file of console) {
  appendFileSync(${JSON.stringify(log)}, statSync(file).size + "\\n");
  while (existsSync(import.meta.dir + "/hold")) await Bun.sleep(10);
  count++;
  console.log(JSON.stringify({ text: transcripts[count - 1] ?? "parte " + count }));
}`);
  const workers = {};
  warmRecognition([process.execPath, warmRecognizerScriptPath], false, workers);
  return {
    ...capture, log, workers,
    async cleanup() {
      stopRecognition(workers);
      await capture.cleanup();
    },
  };
}

for (const untilSilence of [false, true]) {
  test.skipIf(!voiceSupported() || process.platform === "win32")(
    `${untilSilence ? "a call" : "dictation"} previews continuous speech before a pause and transcribes the original audio once at the end`,
    async () => {
      const speech = pcmTone(0.05, 45);
      const capture = await localCaptureFixture(speech);
      const previews: string[] = [];
      const pieces: string[] = [];
      let recording: Awaited<ReturnType<typeof startDictation>> | undefined;
      let hasFinished = false;
      try {
        recording = await startDictation({
          untilSilence,
          onPreview: (text) => previews.push(text),
          onPiece: (text) => pieces.push(text),
          onRecorded: () => { hasFinished = true; },
        }, undefined, capture.workers);
        await capture.go();
        await until(() => previews.length > 0);
        await capture.go(speech);
        await until(() => previews.length > 1);
        expect(previews).toEqual(["parte 1", "parte 2"]);
        expect(pieces).toEqual([]);
        expect(hasFinished).toBe(false);
        if (untilSilence) await capture.go(Buffer.alloc(640 * 15));
        expect(await (untilSilence ? recording.text : recording.stop())).toBe("parte 3");
        expect(hasFinished).toBe(true);
        const sizes = (await readFile(capture.log, "utf8")).trim().split("\n").map(Number);
        expect(sizes.at(-1)!).toBeGreaterThanOrEqual(44 + speech.length * 2);
      } finally {
        recording?.cancel();
        await capture.cleanup();
      }
    },
  );
}

test.skipIf(!voiceSupported() || process.platform === "win32")(
  "long dictation accumulates bounded previews until a pause and starts the next segment cleanly",
  async () => {
    const speech = pcmTone(0.05, 80);
    const capture = await localCaptureFixture(speech, [
      "um", "um dois", "um dois três", "um dois três quatro",
      "um dois três quatro cinco", "dois três quatro cinco seis",
      "Um dois três quatro cinco seis.", "nova frase", "Nova frase.",
    ]);
    const previews: string[] = [];
    const pieces: string[] = [];
    let recording: Awaited<ReturnType<typeof startDictation>> | undefined;
    try {
      recording = await startDictation({
        onPreview: (text) => previews.push(text),
        onPiece: (text) => pieces.push(text),
      }, undefined, capture.workers);
      for (let count = 1; count <= 6; count++) {
        await capture.go();
        await until(() => previews.length >= count);
      }
      expect(previews.at(-1)).toBe("um dois três quatro cinco seis");
      await capture.go(Buffer.alloc(640 * 30));
      await until(() => pieces.length > 0);
      expect(pieces).toEqual(["Um dois três quatro cinco seis."]);
      await capture.go(pcmTone(0.05, 50));
      await until(() => previews.length === 7);
      expect(previews.at(-1)).toBe("nova frase");
      expect(await recording.stop()).toBe("Nova frase.");
      const sizes = (await readFile(capture.log, "utf8")).trim().split("\n").map(Number);
      expect(sizes[5]).toBe(44 + speech.length * 5);
      expect(sizes[6]!).toBeGreaterThanOrEqual(44 + speech.length * 6);
    } finally {
      recording?.cancel();
      await capture.cleanup();
    }
  },
);

test.skipIf(!voiceSupported() || process.platform === "win32")(
  "a slow preview cannot queue more previews or publish after stop",
  async () => {
    const speech = pcmTone(0.05, 45);
    const capture = await localCaptureFixture(speech);
    const hold = join(capture.directory, "hold");
    const previews: string[] = [];
    let speechReports = 0;
    let recording: Awaited<ReturnType<typeof startDictation>> | undefined;
    try {
      await writeFile(hold, "");
      recording = await startDictation({
        onPreview: (text) => previews.push(text),
        onLevel: (level) => { if (level > 0) speechReports++; },
      }, undefined, capture.workers);
      await capture.go();
      await until(() => existsSync(capture.log));
      await capture.go(speech);
      await until(() => speechReports >= 2);
      const finalText = recording.stop();
      await rm(hold);
      expect(await finalText).toBe("parte 2");
      expect(previews).toEqual([]);
    } finally {
      recording?.cancel();
      await capture.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a configured transcription command receives audio only at finalization",
  async () => {
    const capture = await captureFixture(pcmTone(0.05, 65));
    const previews: string[] = [];
    let recording: Awaited<ReturnType<typeof startDictation>> | undefined;
    try {
      let reports = 0;
      recording = await startDictation({
        onPreview: (text) => previews.push(text),
        onLevel: () => reports++,
      });
      await capture.go();
      await until(() => reports >= 3);
      expect(existsSync(capture.captured)).toBe(false);
      expect(await recording.stop()).toBe("fala baixa");
      expect(previews).toEqual([]);
    } finally {
      recording?.cancel();
      await capture.cleanup();
    }
  },
);

for (const [setting, minimum, legacyMinimum] of [
  ["current", "2", "600"],
  ["legacy", undefined, "2"],
] as const) test.skipIf(!voiceSupported() || process.platform === "win32")(`the ${setting} minimum dictation chunk duration cuts audio at pauses while recording`, async () => {
  const speech = pcmTone(0.05, 150);
  const audioCapture = await localCaptureFixture(Buffer.concat([speech, Buffer.alloc(640 * 30), pcmTone(0.05, 50)]));
  const { workers, log } = audioCapture;
  const originalMinimum = process.env.CODEBUN_STT_MIN_CHUNK_SECONDS;
  const originalLegacyMinimum = process.env.CODEBUN_STT_PIECE_S;
  if (minimum === undefined) delete process.env.CODEBUN_STT_MIN_CHUNK_SECONDS;
  else process.env.CODEBUN_STT_MIN_CHUNK_SECONDS = minimum;
  process.env.CODEBUN_STT_PIECE_S = legacyMinimum;
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    const deliveredPieces: string[] = [];
    dictation = await startDictation({ onPiece: (text) => deliveredPieces.push(text) }, undefined, workers);
    await audioCapture.go();
    await until(() => deliveredPieces.length > 0);
    await Bun.sleep(300);
    expect(deliveredPieces).toEqual(["parte 1"]);
    expect(await dictation.stop()).toBe("parte 2");
    const pieceFileSizes = (await readFile(log, "utf8")).trim().split("\n").map(Number);
    expect(pieceFileSizes).toHaveLength(2);
    expect(pieceFileSizes.reduce((sum, size) => sum + size - 44, 0)).toBe(640 * (1 + 150 + 30 + 50 + 1));
  } finally {
    dictation?.cancel();
    if (originalMinimum === undefined) delete process.env.CODEBUN_STT_MIN_CHUNK_SECONDS;
    else process.env.CODEBUN_STT_MIN_CHUNK_SECONDS = originalMinimum;
    if (originalLegacyMinimum === undefined) delete process.env.CODEBUN_STT_PIECE_S;
    else process.env.CODEBUN_STT_PIECE_S = originalLegacyMinimum;
    await audioCapture.cleanup();
  }
});

test.skipIf(process.platform === "win32")("quiet speech followed by silence ends a call turn and reaches ASR", async () => {
  const audioCapture = await captureFixture(Buffer.concat([pcmTone(0.008, 20), Buffer.alloc(640 * 15)]));
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    const order: string[] = [];
    dictation = await startDictation({ untilSilence: true, onSpeech: () => order.push("speech"), onRecorded: () => order.push("ASR") });
    await audioCapture.go();
    expect(await dictation.text).toBe("fala baixa");
    expect(order).toEqual(["speech", "ASR"]);
  } finally { dictation?.cancel(); await audioCapture.cleanup(); }
});

test.skipIf(process.platform === "win32")("an idle recorder is tried only until samples arrive; desktop capture precedes ALSA", async () => {
  const audioCapture = await captureFixture(pcmTone(0.1, 10));
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    await writeFile(join(audioCapture.directory, "parecord"), await readFile(audioCapture.recorder));
    await chmod(join(audioCapture.directory, "parecord"), 0o755);
    await writeFile(audioCapture.recorder, `#!${process.execPath}\nsetInterval(() => {}, 1000);`);
    await writeFile(join(audioCapture.directory, "arecord"), await readFile(join(audioCapture.directory, "parecord")));
    await chmod(join(audioCapture.directory, "arecord"), 0o755);
    const commands = recorderCommands();
    expect(commands.map(([name]) => name)).toEqual(["pw-record", "parecord", "arecord"]);
    dictation = await startDictation();
    await audioCapture.go();
    dictation.cancel();
    expect(await dictation.text).toBe("");
    expect(await Bun.file(audioCapture.captured).exists()).toBe(false);
  } finally { dictation?.cancel(); await audioCapture.cleanup(); }
});

test.skipIf(process.platform === "win32")("a recorder dying after startup rejects instead of masquerading as silence", async () => {
  const audioCapture = await captureFixture(Buffer.alloc(0));
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    await writeFile(audioCapture.recorder, `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(640)); setTimeout(() => process.exit(1), 100);`);
    dictation = await startDictation();
    await expect(dictation.text).rejects.toThrow();
    expect(await Bun.file(audioCapture.captured).exists()).toBe(false);
  } finally { dictation?.cancel(); await audioCapture.cleanup(); }
});

test.skipIf(process.env.CODEBUN_TEST_REAL_VOICE !== "1")(
  "installed ASR transcribes quiet file capture for manual dictation and a call turn",
  async () => {
    expect(voiceInstalled()).toBe(true);
    const espeak = Bun.which("espeak-ng", { PATH: process.env.PATH });
    const ffmpeg = Bun.which("ffmpeg", { PATH: process.env.PATH });
    expect(espeak).not.toBeNull();
    expect(ffmpeg).not.toBeNull();
    const directory = await mkdtemp(join(tmpdir(), "codebun-real-voice-test-"));
    const saved = process.env.CODEBUN_STT;
    delete process.env.CODEBUN_STT;
    try {
      const speech = join(directory, "speech.wav"), raw = join(directory, "speech.pcm");
      for (const argv of [
        [espeak!, "-v", "pt-br", "-s", "145", "-w", speech, "Hoje vamos testar a captura de voz. Abra o projeto e execute os testes."],
        [ffmpeg!, "-loglevel", "error", "-i", speech, "-ar", "16000", "-ac", "1", "-f", "s16le", raw],
      ]) {
        const result = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
        if (result.exitCode) throw new Error(result.stderr.toString());
      }
      const source = await readFile(raw);
      let peak = 0;
      for (let i = 0; i < source.length; i += 2) peak = Math.max(peak, Math.abs(source.readInt16LE(i)));
      for (const untilSilence of [false, true]) {
        const amplitude = untilSilence ? 0.06 : 0.006;
        const pcm = Buffer.alloc(source.length);
        for (let i = 0; i < source.length; i += 2)
          pcm.writeInt16LE(Math.round(source.readInt16LE(i) * (amplitude * 32767 / peak)), i);
        expect(loudness(pcm)).toBeLessThan(0.012);
        if (!untilSilence) expect(loudness(pcm)).toBeLessThan(0.004);
        const audioCapture = await captureFixture(Buffer.concat([pcm, Buffer.alloc(640 * 15)]));
        let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
        try {
          delete process.env.CODEBUN_STT_COMMAND;
          const levels: number[] = [];
          dictation = await startDictation({ untilSilence, onLevel: (level) => levels.push(level) });
          await audioCapture.go();
          await until(() => untilSilence ? levels.some((level) => level > 0) : levels.length >= 3);
          const text = await (untilSilence ? dictation.text : dictation.stop());
          console.log(JSON.stringify({ capture: untilSilence ? "call" : "manual", rms: loudness(pcm), text }));
          expect(text.toLowerCase()).toContain("captura");
          expect(text.toLowerCase()).toContain("voz");
        } finally { dictation?.cancel(); stopRecognition(); await audioCapture.cleanup(); }
      }
    } finally {
      if (saved === undefined) delete process.env.CODEBUN_STT;
      else process.env.CODEBUN_STT = saved;
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a WAV header describes 16 kHz mono 16-bit audio of the right length", () => {
  const file = wav(Buffer.alloc(3200));
  expect(file.toString("latin1", 0, 4)).toBe("RIFF");
  expect(file.readUInt32LE(24)).toBe(16000);
  expect(file.readUInt16LE(22)).toBe(1);
  expect(file.readUInt32LE(40)).toBe(3200);
  expect(file.length).toBe(3244);
});

test("the WAV envelope follows the sample rate, channel count and padded chunks", () => {
  const stereo = wav(Buffer.concat([
    Buffer.alloc(1600),
    Buffer.alloc(1600, Buffer.from([0, 8, 0, 0])),
    Buffer.alloc(800, Buffer.from([0, 64])),
  ]), 8000);
  stereo.writeUInt16LE(2, 22);
  stereo.writeUInt32LE(32000, 28);
  stereo.writeUInt16LE(4, 32);
  const metadata = Buffer.alloc(10);
  metadata.write("JUNK");
  metadata.writeUInt32LE(1, 4);
  const wave = Buffer.concat([stereo.subarray(0, 12), metadata, stereo.subarray(12)]);
  wave.writeUInt32LE(wave.length - 8, 4);

  const envelope = wavLoudnessEnvelope(wave, 50);
  expect(envelope).toMatchObject({ durationMs: 125, frameMs: 50 });
  expect(envelope!.levels).toHaveLength(3);
  expect(envelope!.levels[0]).toBe(0);
  expect(envelope!.levels[1]).toBeCloseTo(Math.sqrt(0.0625 / Math.sqrt(2)) * 2.5);
  expect(envelope!.levels[2]).toBe(1);
  expect(wavLoudnessEnvelope(wave.subarray(0, -1), 50)).toBeUndefined();
});

test.skipIf(process.platform === "win32")("digital silence is empty and a stalled capture fails without starting ASR", async () => {
  const audioCapture = await captureFixture(Buffer.alloc(640));
  let dictation: Awaited<ReturnType<typeof startDictation>> | undefined;
  try {
    dictation = await startDictation();
    expect(await dictation.stop()).toBe("");
    await writeFile(audioCapture.recorder, `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(640)); setInterval(() => {}, 1000);`);
    dictation = await startDictation();
    await expect(dictation.text).rejects.toThrow();
    expect(await Bun.file(audioCapture.captured).exists()).toBe(false);
  } finally { dictation?.cancel(); await audioCapture.cleanup(); }
}, 10_000);

test("API transcription uses the voice language setting and honours the explicit STT override", async () => {
  const keys = ["CODEBUN_STT", "CODEBUN_STT_COMMAND", "CODEBUN_STT_LANG", "OPENAI_API_KEY", "OPENAI_BASE_URL"];
  const saved = keys.map((key) => process.env[key]);
  const directory = await mkdtemp(join(tmpdir(), "codebun-language-test-"));
  const languages: (string | null)[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    const form = await request.formData();
    languages.push(form.get("language") as string | null);
    return Response.json({ text: "hola" });
  }});
  try {
    process.env.CODEBUN_STT = "openai";
    delete process.env.CODEBUN_STT_COMMAND;
    delete process.env.CODEBUN_STT_LANG;
    process.env.OPENAI_API_KEY = "local-test-key";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    const speechLanguage = spokenLanguage((key) => key === "voice:language" ? "es" : undefined);
    const file = join(directory, "audio.wav");
    await writeFile(file, wav(pcmTone(0.1, 10)));
    expect(await transcribe(file, speechLanguage)).toBe("hola");
    process.env.CODEBUN_STT_LANG = "en";
    await transcribe(file, speechLanguage);
    process.env.CODEBUN_STT_LANG = "auto";
    await transcribe(file, speechLanguage);
    expect(languages).toEqual(["es", "en", null]);
  } finally {
    server.stop(true);
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
    await rm(directory, { recursive: true, force: true });
  }
});

test("the recognizer's JSON line is found after its log lines", () => {
  expect(
    recognitionText(
      'Creating recognizer ...\n{"lang": "", "text": " rode os testes", "tokens": []}\n',
    ),
  ).toBe(" rode os testes");
  expect(recognitionText("nothing here")).toBe("");
});

test("what is said aloud has no code, links or markup", () => {
  const spokenText = speakable(
    "## Pronto\n\nAlterei `src/app.ts` e o [guia](https://x.dev/a).\n\n```ts\nconst a = 1;\n```\n\n- primeiro item\n- **segundo** item\n\nVeja https://example.com/x agora.",
  );
  expect(spokenText).toBe(
    "Pronto. Alterei src/app.ts e o guia. Trecho de código omitido. primeiro item. segundo item. Veja agora.",
  );
  expect(speakable("- só isso")).toBe("só isso");
  expect(speakable(`${"Uma frase. ".repeat(200)}`).length).toBeLessThanOrEqual(900);
});

test("speech starts at the first suitable pause by 60 characters, then groups sentences", () => {
  const pieces = speechPieces(`${"Uma frase curta. ".repeat(30)}`);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.every((piece) => piece.length <= 200)).toBe(true);
  expect(pieces[0]).toBe("Uma frase curta. Uma frase curta.");
  expect(pieces[1]!.length).toBeGreaterThan(80);
  expect(speechPieces("O código está pronto para revisão, e eu já conferi os testes locais.")).toEqual([
    "O código está pronto para revisão,",
    "e eu já conferi os testes locais.",
  ]);
  const noPause = "O código já pode passar pela revisão depois que todos os testes locais terminarem.";
  const [first, ...rest] = speechPieces(noPause);
  expect(first).toBe("O código já pode passar pela revisão depois que todos os");
  expect([first, ...rest].join(" ")).toBe(noPause);
  expect(speechPieces("Certo.")).toEqual(["Certo."]);
  expect(speechPieces("")).toEqual([]);
});

test.skipIf(process.platform !== "linux")(
  "voice audio reports the envelope before each synthesized piece and signals its playback end",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-speech-piece-test-"));
    const wave = join(directory, "speech.wav");
    const played = join(directory, "played");
    const environment = { CODEBUN_STATE_DIR: directory, CODEBUN_VOICE_DIR: directory, PATH: directory };
    const saved = Object.keys(environment).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, environment);
    try {
      for (const folder of ["runtime/bin", "stt", "tts"])
        await mkdir(join(directory, folder), { recursive: true });
      for (const probe of ["runtime/bin/sherpa-onnx-offline", "stt/encoder.int8.onnx", "tts/vocoder.int8.onnx"])
        await writeFile(join(directory, probe), "");
      const synthesizer = join(directory, "runtime/bin/sherpa-onnx-offline-tts");
      await writeFile(wave, wav(Buffer.concat([Buffer.alloc(1600), Buffer.alloc(1600, Buffer.from([0, 8]))])));
      await writeFile(synthesizer, `#!${process.execPath}
const output = process.argv.find((argument) => argument.startsWith("--output-filename=")).split("=")[1];
await Bun.write(output, Bun.file(${JSON.stringify(wave)}));`, { mode: 0o755 });
      await writeFile(join(directory, "pw-play"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
appendFileSync(${JSON.stringify(played)}, basename(process.argv.at(-1)) + "\\n");`, { mode: 0o755 });

      const pieces: SpeechPiece[] = [];
      const playbackLog: string[] = [];
      const readPlayedPieces = () => existsSync(played) ? readFileSync(played, "utf8") : "";
      const audio = createVoiceAudio(() => voiceSettings(), () => "pt");
      await audio.speak("O código está pronto para revisão, e eu já conferi os testes locais.", undefined, {
        onPiece: (piece) => {
          pieces.push(piece);
          playbackLog.push(readPlayedPieces());
          return () => void playbackLog.push(readPlayedPieces());
        },
      }).done;

      expect(pieces).toEqual([
        { text: "O código está pronto para revisão,", levels: [0, 0.625], durationMs: 100, frameMs: 50 },
        { text: "e eu já conferi os testes locais.", levels: [0, 0.625], durationMs: 100, frameMs: 50 },
      ]);
      expect(playbackLog).toEqual(["", "0.wav\n", "0.wav\n", "0.wav\n1.wav\n"]);
      const previousClip = Promise.withResolvers<void>();
      const clip = audio.speak("Tudo pronto?", "pt", {
        playAfter: previousClip.promise,
        useCallIntonation: true,
        onPiece: (piece) => { pieces.push(piece); },
      });
      await Bun.sleep(120);
      expect(pieces).toHaveLength(2);
      expect(readPlayedPieces()).toBe("0.wav\n1.wav\n");
      previousClip.resolve();
      await clip.done;
      expect(pieces.at(-1)?.text).toBe("Tudo pronto?");
      expect(readPlayedPieces()).toBe("0.wav\n1.wav\n0.wav\n");
    } finally {
      for (const [key, previous] of saved)
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a warm TTS worker takes one JSON line per piece and uses the CLI if it cannot answer",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-voice-test-"));
    const requestLog = join(directory, "requests");
    const played = join(directory, "played");
    const resume = join(directory, "resume");
    const waiting = join(directory, "waiting");
    const ended = join(directory, "ended");
    const workers = new Set<childProcess.ChildProcess>();
    const env = {
      CODEBUN_VOICE_DIR: directory,
      CODEBUN_STATE_DIR: directory,
      CODEBUN_TTS_IDLE_MS: "100",
      PATH: directory,
    };
    const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    try {
      for (const folder of ["runtime/bin", "runtime/lib", "stt", "tts"])
        await mkdir(join(directory, folder), { recursive: true });
      await writeFile(join(directory, "runtime/bin/sherpa-onnx-offline"), "");
      await writeFile(join(directory, "stt/encoder.int8.onnx"), "");
      await writeFile(join(directory, "tts/vocoder.int8.onnx"), "");
      const oneShot = join(directory, "runtime/bin/sherpa-onnx-offline-tts");
      const player = join(directory, "pw-play");
      await writeFile(oneShot, `#!${process.execPath}
const args = process.argv.slice(2);
const out = args.find((arg) => arg.startsWith("--output-filename=")).split("=")[1];
await Bun.write(out, JSON.stringify(args));
`);
      await writeFile(player, `#!${process.execPath}
await Bun.write(${JSON.stringify(played)}, Bun.file(process.argv.at(-1)));
`);
      await chmod(oneShot, 0o755);
      await chmod(player, 0o755);
      const readPlayback = async () => readFile(played, "utf8");
      const expectCli = async (text: string, lang = "pt", speaker = 0, speed = 1.05) => {
        const commandArguments = JSON.parse(await readPlayback());
        expect(commandArguments.slice(-2)).toEqual(["--", text]);
        expect(commandArguments).toContain(`--lang=${lang}`);
        expect(commandArguments).toContain(`--sid=${speaker}`);
        expect(commandArguments).toContain(`--speed=${speed}`);
        expect(commandArguments).toContain("--num-steps=8");
      };
      const requests = async () =>
        (await readFile(requestLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

      warmSpeech();
      await speak("Certo.", "pt", { speaker: 0 }).done;
      await expectCli("Certo.");
      await writeFile(join(directory, "runtime/lib/libsherpa-onnx-c-api.so"), "");

      const worker = join(directory, "loaded.js");
      await writeFile(worker, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(${JSON.stringify(requestLog)}, line + "\\n");
  const { text, out } = JSON.parse(line);
  if (text === "Caiu.") process.exit(1);
  if (text === "Trava.") await new Promise(() => {});
  if (text === "Falhou.") { console.log(""); continue; }
  if (text === "Aguarde.") {
    await Bun.write(${JSON.stringify(waiting)}, "");
    while (!await Bun.file(${JSON.stringify(resume)}).exists()) await Bun.sleep(10);
  }
  await Bun.write(out, String(process.pid));
  console.log(out);
}
await Bun.write(${JSON.stringify(ended)}, "");
`);
      const startWorker = (hold: boolean) => {
        const spawn = childProcess.spawn;
        const spawnWorker = (command: string, _args?: readonly string[], options: childProcess.SpawnOptions = {}) => {
          const child = spawn(command, [worker], options);
          workers.add(child);
          child.once("close", () => workers.delete(child));
          return child;
        };
        const mock = spyOn(childProcess, "spawn").mockImplementation(spawnWorker as typeof spawn);
        try {
          warmSpeech(hold);
          expect(mock).toHaveBeenCalledTimes(1);
          warmSpeech(hold);
          expect(mock).toHaveBeenCalledTimes(1);
        } finally {
          mock.mockRestore();
        }
      };

      startWorker(true);
      await speak('Certo, "pode seguir".', "pt", { speaker: 4 }).done;
      const pid = await readPlayback();
      expect(pid).toMatch(/^\d+$/);
      const first = (await requests())[0];
      expect(first).toEqual({
        text: 'Certo, "pode seguir".', lang: "pt", sid: 4, speed: 1.05, steps: 8, out: first.out,
      });
      expect(first.out).toEndWith("/0.wav");
      await Bun.sleep(200);
      await speak("Cambiar.", "es", { speaker: 6 }).done;
      expect(await readPlayback()).toBe(pid);
      expect((await requests())[1]).toMatchObject({ text: "Cambiar.", lang: "es", sid: 6, speed: 1.05 });

      await speak("Duas\nlinhas.", "pt", { speaker: 0 }).done;
      expect(await readPlayback()).toBe(pid);
      expect((await requests())[2]).toMatchObject({ text: "Duas. linhas." });
      await speak("Falhou.", "unsupported", { speaker: 2 }).done;
      await expectCli("Falhou.", "en", 2);
      expect((await requests())[3]).toMatchObject({ text: "Falhou.", lang: "en" });

      const speech = speak("Aguarde.", "pt");
      await until(() => existsSync(waiting));
      speech.stop();
      await speech.done;
      const lastRequest = (await requests()).at(-1);
      await writeFile(resume, "");
      await until(() => !existsSync(dirname(lastRequest.out)));
      await expectCli("Falhou.", "en", 2);
      await speak("Novamente.", "pt").done;
      expect(await readPlayback()).toBe(pid);
      stopSpeechEngine();
      await until(() => existsSync(ended));

      await rm(ended);
      startWorker(false);
      await speak("Certo.", "pt").done;
      expect(await readPlayback()).toMatch(/^\d+$/);
      await until(() => existsSync(ended));
      await speak("Certo.", "pt", { speaker: 0 }).done;
      await expectCli("Certo.");

      startWorker(true);
      await speak("Caiu.", "pt", { speaker: 0 }).done;
      await expectCli("Caiu.");

      startWorker(true);
      process.env.CODEBUN_TTS_TIMEOUT_MS = "200";
      await speak("Trava.", "pt", { speaker: 0 }).done;
      await expectCli("Trava.");
      delete process.env.CODEBUN_TTS_TIMEOUT_MS;
    } finally {
      stopSpeechEngine();
      for (const child of workers) child.kill();
      for (const [key, value] of saved)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a voice part is downloaded, checked against its hash and unpacked whole", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-voice-test-"));
  const saved = process.env.CODEBUN_VOICE_DIR;
  process.env.CODEBUN_VOICE_DIR = join(directory, "voice");
  try {
    await mkdir(join(directory, "pack/model-v1"), { recursive: true });
    await writeFile(join(directory, "pack/model-v1/weights.bin"), "weights");
    const archive = join(directory, "model.tar.bz2");
    const tar = Bun.spawnSync(["tar", "-cjf", archive, "-C", join(directory, "pack"), "model-v1"]);
    expect(tar.exitCode).toBe(0);
    const part = {
      dir: "stt",
      url: `file://${archive}`,
      sha256: createHash("sha256").update(await readFile(archive)).digest("hex"),
      bytes: 100,
      probe: "weights.bin",
    };
    await expect(installParts([{ ...part, sha256: "0".repeat(64) }])).rejects.toThrow();
    expect(await Bun.file(join(directory, "voice/stt/weights.bin")).exists()).toBe(false);
    const progress: number[] = [];
    await installParts([part], (fraction) => progress.push(fraction));
    expect(await Bun.file(join(directory, "voice/stt/weights.bin")).text()).toBe("weights");
    expect(progress.at(-1)).toBe(1);
    await rm(archive);
    await installParts([part]);
  } finally {
    if (saved === undefined) delete process.env.CODEBUN_VOICE_DIR;
    else process.env.CODEBUN_VOICE_DIR = saved;
    await rm(directory, { recursive: true, force: true });
  }
});

test("a download that goes quiet fails instead of hanging, and leaves nothing behind", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-voice-test-"));
  const saved = { dir: process.env.CODEBUN_VOICE_DIR, stall: process.env.CODEBUN_VOICE_STALL_MS };
  process.env.CODEBUN_VOICE_DIR = join(directory, "voice");
  process.env.CODEBUN_VOICE_STALL_MS = "150";
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
          },
        }),
      ),
  });
  try {
    await expect(
      installParts([
        { dir: "stt", url: `http://localhost:${server.port}/x`, sha256: "0", bytes: 100, probe: "p" },
      ]),
    ).rejects.toThrow();
    expect(await Array.fromAsync(new Bun.Glob("*").scan({ cwd: join(directory, "voice"), onlyFiles: false }))).toEqual([]);
  } finally {
    server.stop(true);
    for (const [key, value] of [["CODEBUN_VOICE_DIR", saved.dir], ["CODEBUN_VOICE_STALL_MS", saved.stall]] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await rm(directory, { recursive: true, force: true });
  }
});

test.skipIf(!voiceSupported() || process.platform === "win32")(
  "a loaded recognizer answers every recording; without one, or when it fails, the model loads per call",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-voice-test-"));
    const keys = ["CODEBUN_VOICE_DIR", "CODEBUN_STT_IDLE_MS", "CODEBUN_STT_COMMAND", "CODEBUN_STT"];
    const saved = keys.map((key) => process.env[key]);
    for (const key of keys) delete process.env[key];
    process.env.CODEBUN_VOICE_DIR = directory;
    process.env.CODEBUN_STT_IDLE_MS = "400";
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    try {
      for (const folder of ["runtime/bin", "stt", "tts"])
        await mkdir(join(directory, folder), { recursive: true });
      await writeFile(join(directory, "stt/encoder.int8.onnx"), "");
      await writeFile(join(directory, "tts/vocoder.int8.onnx"), "");
      const oneShot = join(directory, "runtime/bin/sherpa-onnx-offline");
      await writeFile(oneShot, `#!/bin/sh\necho 'loading'\necho '{"text": " one shot"}'\n`);
      await chmod(oneShot, 0o755);
      const warmRecognizerScriptPath = join(directory, "loaded.js");
      await writeFile(
        warmRecognizerScriptPath,
        `for await (const file of console)
           console.log(file.endsWith("unreadable.wav") ? "" : JSON.stringify({ text: " loaded " + process.pid }));`,
      );

      expect(await transcribe("a.wav")).toBe("one shot");

      warmRecognition([process.execPath, warmRecognizerScriptPath]);
      warmRecognition([process.execPath, warmRecognizerScriptPath]);
      const first = await transcribe("a.wav");
      expect(first).toMatch(/^loaded \d+$/);
      expect(await transcribe("b.wav")).toBe(first);
      expect(await transcribe("unreadable.wav")).toBe("one shot");

      const pid = Number(first.split(" ")[1]);
      expect(alive(pid)).toBe(true);
      for (let wait = 0; wait < 100 && alive(pid); wait++) await Bun.sleep(50);
      expect(alive(pid)).toBe(false);
      expect(await transcribe("a.wav")).toBe("one shot");

      warmRecognition([process.execPath, "-e", "for await (const file of console) process.exit(1)"]);
      expect(await transcribe("a.wav")).toBe("one shot");

      warmRecognition([process.execPath, warmRecognizerScriptPath]);
      const restartedRecognizerPid = Number((await transcribe("a.wav")).split(" ")[1]);
      expect(restartedRecognizerPid).not.toBe(pid);
      stopRecognition();
      for (let wait = 0; wait < 100 && alive(restartedRecognizerPid); wait++) await Bun.sleep(50);
      expect(alive(restartedRecognizerPid)).toBe(false);

      warmRecognition([process.execPath, warmRecognizerScriptPath], true);
      const heldRecognizerPid = Number((await transcribe("a.wav")).split(" ")[1]);
      await Bun.sleep(700);
      expect(alive(heldRecognizerPid)).toBe(true);
      stopRecognition();
      for (let wait = 0; wait < 100 && alive(heldRecognizerPid); wait++) await Bun.sleep(50);
      expect(alive(heldRecognizerPid)).toBe(false);
    } finally {
      stopRecognition();
      keys.forEach((key, index) => {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      });
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("what is said fits a budget of characters or sentences, cut between sentences, the first always whole", () => {
  const longThirdSentence = `Terceira frase ${"bem comprida ".repeat(12)}mesmo.`;
  const multiSentenceText = `Primeira frase curta. Segunda frase um pouco maior que a primeira. ${longThirdSentence} Quarta frase.`;
  expect(speakable(multiSentenceText, 200)).toBe("Primeira frase curta. Segunda frase um pouco maior que a primeira.");
  expect(speakable(multiSentenceText, 900)).toBe(multiSentenceText);
  expect(speakable(multiSentenceText, 900, 1)).toBe("Primeira frase curta.");
  expect(speakable(multiSentenceText, 900, 2)).toBe("Primeira frase curta. Segunda frase um pouco maior que a primeira.");
  expect(speakable("Veja src/app.ts e o resto. Depois isso.", 10)).toBe("Veja src/app.ts e o resto.");
  expect(speakable("", 200)).toBe("");
});

test("the voice's settings are preferences read through one function, the environment winning and numbers kept in range", () => {
  const saved = process.env.CODEBUN_TTS_VOICE;
  delete process.env.CODEBUN_TTS_VOICE;
  try {
    expect(voiceSetting("speaker")).toBe(5);
    expect(voiceSetting("tones")).toBe(true);
    const savedPreferences: Record<string, string> = {
      "voice:speaker": "7", "voice:tones": "0", "voice:speed": "9", "voice:silenceMs": "400", "voice:detail": "normal",
    };
    const readPreference = (key: string) => savedPreferences[key];
    expect(voiceSetting("speaker", readPreference)).toBe(7);
    expect(voiceSetting("tones", readPreference)).toBe(false);
    expect(voiceSettings(readPreference)).not.toHaveProperty("speed");
    expect(voiceSetting("detail", readPreference)).toBe("normal");
    expect(voiceSettings(readPreference)).toMatchObject({ speaker: 7, toneLevel: 0.12, silenceMs: 400, language: "auto" });
    process.env.CODEBUN_TTS_VOICE = "3";
    expect(voiceSetting("speaker", readPreference)).toBe(3);
    process.env.CODEBUN_TTS_VOICE = "many";
    expect(voiceSetting("speaker", readPreference)).toBe(7);
    const turn = new Segmenter(voiceSetting("sensitivity", readPreference), voiceSetting("silenceMs", readPreference));
    for (let frame = 0; frame < 30; frame++) turn.push(tone(0.2));
    const silenceDecisions = Array.from({ length: 25 }, () => turn.push(tone(0.002)));
    expect(silenceDecisions.indexOf(true)).toBe(19);
  } finally {
    if (saved === undefined) delete process.env.CODEBUN_TTS_VOICE;
    else process.env.CODEBUN_TTS_VOICE = saved;
  }
});

test("dictation transcribes through CODEBUN_STT_COMMAND and drops whisper noise marks", async () => {
  const saved = process.env.CODEBUN_STT_COMMAND;
  process.env.CODEBUN_STT_COMMAND = "echo ' olá  mundo [BLANK_AUDIO]' #";
  try {
    expect(await transcribe("/tmp/it's audio.wav")).toBe("olá mundo");
    expect(stripNoiseMarkers(" (risos) faça  o deploy\n[Música]")).toBe(
      "faça o deploy",
    );
    process.env.CODEBUN_STT_COMMAND = "cat {file}";
    const sandbox = await fixture();
    const path = join(sandbox.directory, "it's.txt");
    await writeFile(path, "texto  do arquivo");
    expect(await transcribe(path)).toBe("texto do arquivo");
    await sandbox.cleanup();
  } finally {
    if (saved === undefined) delete process.env.CODEBUN_STT_COMMAND;
    else process.env.CODEBUN_STT_COMMAND = saved;
  }
});

test("a failed local transcriber identifies the transcription error", async () => {
  const saved = process.env.CODEBUN_STT_COMMAND;
  process.env.CODEBUN_STT_COMMAND = "exit 1 #";
  try {
    await expect(transcribe("audio.wav")).rejects.toThrow(
      t("voice.transcriptionFailed", { detail: t("voice.exit", { code: 1 }) }),
    );
  } finally {
    if (saved === undefined) delete process.env.CODEBUN_STT_COMMAND;
    else process.env.CODEBUN_STT_COMMAND = saved;
  }
});

test("only explicit hang-up commands end immediately without playback", () => {
  for (const command of [
    "Pode desligar",
    "Obrigado, pode desligar.",
    "Pode encerrar a ligação, por favor",
    "Please end the call.",
  ])
    expect(isHangupCommand(command)).toBe(true);
  for (const request of [
    "Ah, então tchau",
    "Obrigado!",
    "Valeu, era isso por hoje.",
    "Ok, thanks, bye",
    "Como se diz tchau em inglês?",
    "Não pode desligar",
    "Pode desligar?",
    "Obrigado, agora rode os testes",
    "desliga a luz da sala",
    "pode encerrar a tarefa de build",
    "Quero saber o que falta",
    "",
  ])
    expect(isHangupCommand(request)).toBe(false);
});

test("only standalone sign-offs qualify for a local spoken farewell", () => {
  for (const phrase of [
    "TCHAU!", "Ah, então tchau", "Ah, então. Pode terminar. Tchau.",
    "Pode finalizar a chamada, obrigada, até mais.", "Valeu, até amanhã!",
  ]) expect(isCallFarewell(phrase, "pt")).toBe(true);
  for (const phrase of [
    "Obrigado", "Pode terminar.", "Pode terminar os testes. Tchau.",
    "Não desligue, tchau", "Tchau?", "“Tchau”", "'Tchau'", "Até mais tarde talvez",
    "Diga tchau.", "Tchau, mas antes olha isso", "Se eu falar tchau", "Tchau ou até logo?",
  ]) expect(isCallFarewell(phrase, "pt")).toBe(false);
  expect(isCallFarewell("Ok, thanks, bye!", "en")).toBe(true);
  expect(isCallFarewell("Gracias, adiós.", "es")).toBe(true);
  expect(isCallFarewell("Merci, à bientôt.", "fr")).toBe(true);
  expect(isCallFarewell("Danke, tschüss.", "de")).toBe(true);
  expect(isCallFarewell("Bye!", "pt")).toBe(false);
  expect(callSpeechPieces("Perfeito, obrigado. Tchau!")).toEqual(["Perfeito, obrigado. Tchau!"]);
});

test("acknowledgments only repeat known topics and revalidate prepared wording", () => {
  const request = "A qualidade do layout e do layout novo, os testes, os custos e meus dados pessoais.";
  const first = callAcknowledgment(request, "pt")!;
  expect(first).toContain("qualidade, layout e testes");
  expect(first).not.toContain("pessoais");
  expect(callAcknowledgment(request, "pt", first)).not.toBe(first);
  expect(callAcknowledgment(request, "pt", undefined, first)).toBe(first);
  const changed = "Quero saber como a voz e a entonação funcionam juntas nesse novo sistema.";
  expect(callAcknowledgment(changed, "pt", undefined, first)).toContain("voz e entonação");
  expect(callAcknowledgment("E o layout?", "pt")).toBeUndefined();
  expect(callAcknowledgment(request, "it")).toBeUndefined();
});
