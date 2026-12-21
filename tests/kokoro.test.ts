import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  truncate,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import assets from "../src/adapters/voice/kokoro-assets.json";
import { speechSpeed } from "../src/adapters/voice/voice-speech";
import { kokoroPhonemes } from "../src/adapters/voice/kokoro-phonemes";
import * as worker from "../src/adapters/voice/voice-speech-worker";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as downloads from "../src/adapters/voice/voice-download";
import {
  installVoice,
  kokoroDirectory,
  kokoroState,
  voiceInstalled,
} from "../src/adapters/voice/voice-installation";
import {
  hasKokoroAudio,
  verifyInstalledKokoro,
  kokoroLanguages,
  kokoroSpeakerId,
  sherpaMetadata,
} from "../src/adapters/voice/kokoro";
import { speak, wav } from "../src/adapters/voice/voice";
import { t } from "../src/i18n/core";

let directory: string;
const environment = [
  "CODEBUN_VOICE_DIR",
  "CODEBUN_STATE_DIR",
  "HF_TOKEN",
  "CODEBUN_TTS_SPEED",
  "PATH",
  "CODEBUN_TTS_TIMEOUT_MS",
];
const original = new Map<string, string | undefined>();

beforeEach(async () => {
  for (const name of environment) original.set(name, process.env[name]);
  directory = await mkdtemp(join(tmpdir(), "codebun-kokoro-"));
  process.env.CODEBUN_VOICE_DIR = directory;
  process.env.CODEBUN_STATE_DIR = directory;
  process.env.CODEBUN_TTS_SPEED = "2";
  delete process.env.HF_TOKEN;
  process.env.PATH = directory + ":" + process.env.PATH;
});

afterEach(async () => {
  for (const [name, previous] of original) {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
  await rm(directory, { recursive: true, force: true });
});

async function writeFixture(name: string, content: string | Buffer = "") {
  const file = join(directory, name);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content, { mode: 0o755 });
}

async function installRecognitionFixture() {
  await writeFixture("runtime/bin/sherpa-onnx-offline");
  await writeFixture("stt/encoder.int8.onnx");
}

test("automatic pace is independent from the previous speed preference", () => {
  expect(speechSpeed("Todos os testes passaram.")).toBe(1.05);
  expect(speechSpeed("Você quer continuar?")).toBe(1);
  expect(speechSpeed("Há 12 arquivos.")).toBe(0.96);
  expect(speechSpeed("Verifique a API.")).toBe(0.96);
});

test("call pace gives short replies and pauses room without rushing questions or numbers", () => {
  expect(speechSpeed("Tchau!", true)).toBe(0.99);
  expect(speechSpeed("Você falou de voz, layout e testes.", true)).toBe(1.02);
  expect(speechSpeed("Você quer continuar?", true)).toBe(1);
  expect(speechSpeed("São 12 arquivos!", true)).toBe(0.96);
  expect(speechSpeed("Tchau!")).toBe(1.05);
});

test("Kokoro preserves punctuation, selects Brazilian Portuguese and bounds phoneme lengths", () => {
  const bytes = Buffer.alloc(2048);
  const pronounce = kokoroPhonemes({
    HEAPU8: bytes,
    _free: () => {},
    eSpeakNGWorker: class {
      set_voice(language: string) {
        return language === "pt-br" ? 0 : 1;
      }
      convert_to_phonemes(text: string) {
        bytes.fill(0);
        bytes.write(text, 1);
        return { ptr: 1 };
      }
    },
  });
  const words = (text: string) =>
    pronounce(text, "pt").map((sentence) => String.fromCodePoint(...sentence));
  expect(words("Olá, tudo bem?")).toEqual(["Olá, tudo bem?"]);
  expect(words("teste ".repeat(200)).every((line) => line.length < 510)).toBe(
    true,
  );
  expect(words("a".repeat(1000)).join("")).toBe("a".repeat(1000));
});

test("Kokoro lists the actual voices for each language before installation", () => {
  for (const [language, names] of Object.entries({
    pt: ["Dora", "Santa", "Alex"],
    en: ["Heart", "Michael"],
    es: ["Dora", "Alex"],
    fr: ["Siwis"],
  })) {
    const setup = kokoroState(language);
    expect(setup?.installed).toBe(false);
    expect(setup?.speakers.filter(Boolean)).toEqual(names);
  }
  expect(kokoroState("de")).toBeUndefined();
});

test("anonymous setup rejects bad checksums and keeps the previous voice and recognition", async () => {
  await installRecognitionFixture();
  await writeFixture("tts/vocoder.int8.onnx");
  const network = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("damaged"),
  );
  try {
    await expect(installVoice()).rejects.toThrow(t("voice.downloadCorrupt"));
    expect(network.mock.calls[0]![0]).toContain("/resolve/" + assets.revision);
    expect(network.mock.calls[0]![1]?.headers).toBeUndefined();
    expect(voiceInstalled("pt")).toBe(true);
    expect(kokoroState("pt")?.installed).toBe(false);
    expect(kokoroState("ja")).toBeUndefined();
    expect((await readdir(directory)).sort()).toEqual([
      "runtime",
      "stt",
      "tts",
    ]);
  } finally {
    network.mockRestore();
  }
});

async function createRuntimeArchive() {
  await writeFixture("sample.wav", wav(Buffer.alloc(4800, 12), 24000));
  for (const [name, size] of [
    ["espeak-ng.js", 841996],
    ["espeak-ng.data", 24014553],
  ] as const) {
    await writeFixture("runtime-fixture/" + name);
    await truncate(join(directory, "runtime-fixture", name), size);
  }
  const archive = join(directory, "runtime.tar.gz");
  const tar = Bun.spawnSync([
    "tar",
    "-czf",
    archive,
    "-C",
    directory,
    "runtime-fixture",
  ]);
  expect(tar.exitCode).toBe(0);
  return readFile(archive);
}

async function installKokoroFixture() {
  await installRecognitionFixture();
  const archive = await createRuntimeArchive();
  const synthesizer = spyOn(worker, "synthesizeKokoro").mockImplementation(
    async (_root, request) => {
      await writeFile(
        request.out,
        await readFile(join(directory, "sample.wav")),
      );
      return request.out;
    },
  );
  const downloaded: string[] = [];
  const download = spyOn(downloads, "downloadVoiceFile").mockImplementation(
    async (asset, path, reportBytes) => {
      downloaded.push(asset.url);
      await writeFile(path, path.endsWith(".tgz") ? archive : "");
      if (!path.endsWith(".tgz")) await truncate(path, asset.bytes);
      reportBytes(asset.bytes);
    },
  );
  try {
    const progress: number[] = [];
    await installVoice((fraction) => progress.push(fraction), "kokoro");
    expect(downloaded).toHaveLength(10);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((left, right) => left - right));
    await installVoice(undefined, "kokoro");
    expect(downloaded).toHaveLength(10);
  } finally {
    download.mockRestore();
    synthesizer.mockRestore();
  }
}

const linux = process.platform === "linux" ? test : test.skip;

linux(
  "a single setup installs four languages, preserves voice IDs and detects missing speakers",
  async () => {
    await installKokoroFixture();
    for (const language of kokoroLanguages) {
      expect(voiceInstalled(language)).toBe(true);
      expect(kokoroState(language)?.speakers).toHaveLength(10);
    }
    expect(kokoroState("pt")?.speakers?.[5]).toBe("Santa");
    expect(kokoroState("pt")?.downloadBytes).toBe(0);
    expect(voiceInstalled("ja")).toBe(false);
    expect(kokoroSpeakerId("pt", 9)).toBe(kokoroSpeakerId("pt", 5));
    expect(kokoroSpeakerId("fr", 6)).toBe(kokoroSpeakerId("fr", 0));
    expect(kokoroSpeakerId("pt", 6)).not.toBe(kokoroSpeakerId("pt", 5));
    expect(await Bun.file(join(kokoroDirectory(), "model.onnx")).size).toBe(
      assets.model.bytes + sherpaMetadata.length,
    );
    await truncate(join(kokoroDirectory(), "voices.bin"), 1);
    expect(kokoroState("pt")?.installed).toBe(false);
    expect(voiceInstalled("pt")).toBe(false);
  },
);

linux(
  "offline calls use Kokoro audio unchanged and switch to Supertonic only by language or failure",
  async () => {
    await installKokoroFixture();
    await writeFixture(
      "pw-play",
      '#!/bin/sh\ncp "$1" "$CODEBUN_VOICE_DIR/played"\n',
    );
    const played = join(directory, "played");
    const durations: number[] = [];
    const synthesize = spyOn(worker, "synthesizeKokoro").mockImplementation(
      async (_root, request) => {
        await writeFile(
          request.out,
          await readFile(join(directory, "sample.wav")),
        );
        return request.out;
      },
    );
    try {
      await speak("Tudo bem?", "pt", {
        speaker: 5,
        useCallIntonation: true,
        onPiece(piece) {
          durations.push(piece.durationMs);
        },
      }).done;
      expect(durations).toEqual([100]);
      expect(await readFile(played)).toEqual(
        await readFile(join(directory, "sample.wav")),
      );
      expect(synthesize.mock.calls[0]![1]).toMatchObject({
        lang: "pt",
        sid: 5,
        speed: 1,
        text: "Tudo bem?",
      });
      await writeFixture("tts/vocoder.int8.onnx");
      await writeFixture(
        "runtime/bin/sherpa-onnx-offline-tts",
        `#!${process.execPath}
const output = process.argv.find(arg => arg.startsWith("--output-filename="));
await Bun.write(output.split("=")[1], "supertonic");
`,
      );
      await speak("Tudo bem?", "pt", { speaker: 6 }).done;
      expect(synthesize.mock.calls[1]![1].sid).toBe(6);
      expect(await readFile(played)).toEqual(await readFile(join(directory, "sample.wav")));
      await rm(played);
      await speak("Ciao!", "it").done;
      expect(await readFile(played, "utf8")).toBe("supertonic");
      await rm(played);
      expect(synthesize).toHaveBeenCalledTimes(2);
      synthesize.mockImplementation(() => undefined);
      expect(kokoroState("pt")?.installed).toBe(true);
      await speak("Tudo bem?", "pt").done;
      expect(await readFile(played, "utf8")).toBe("supertonic");
      expect(kokoroState("pt")?.installed).toBe(false);
    } finally {
      synthesize.mockRestore();
    }
  },
);

test("cancelling a Kokoro download removes the staging directory and allows retry", async () => {
  await installRecognitionFixture();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: URL | RequestInfo, options?: RequestInit) => {
        started.resolve();
        return new Promise<Response>((_, reject) =>
          options?.signal?.addEventListener(
            "abort",
            () => reject(options.signal?.reason),
            { once: true },
          ),
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const installation = installVoice(undefined, "kokoro", controller.signal);
    await started.promise;
    controller.abort();
    await expect(installation).rejects.toThrow();
    expect((await readdir(directory)).sort()).toEqual(["runtime", "stt"]);
    network.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(installVoice(undefined, "kokoro")).rejects.toThrow(
      t("voice.downloadFailed", { status: 401 }),
    );
    expect((await readdir(directory)).sort()).toEqual(["runtime", "stt"]);
  } finally {
    network.mockRestore();
  }
});

test.skipIf(!process.env.CODEBUN_TEST_KOKORO_DIR)(
  "offline Kokoro generates non-silent speech for each installed language",
  async () => {
    process.env.CODEBUN_VOICE_DIR = process.env.CODEBUN_TEST_KOKORO_DIR!;
    expect(await verifyInstalledKokoro(kokoroDirectory())).toBe(true);
    const workers = {};
    try {
      for (const [lang, text] of Object.entries({
        pt: "Olá, tudo bem?",
        en: "Hello.",
        es: "Hola.",
        fr: "Bonjour.",
      })) {
        const out = join(directory, lang + ".wav");
        expect(
          await worker.synthesizeKokoro(
            kokoroDirectory(),
            { lang, text, sid: 5, speed: speechSpeed(text), out },
            workers,
          ),
        ).toBe(out);
        expect(await hasKokoroAudio(out)).toBe(true);
      }
    } finally {
      worker.stopSpeechEngine(workers);
    }
  },
  60000,
);
