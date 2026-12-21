import { rm } from "node:fs/promises";
import { statSync } from "node:fs";
import { join } from "node:path";
import assets from "./kokoro-assets.json";
import { readWavPcm } from "./voice-pcm";

export const kokoroVersion = "kokoro-82m-v1-int8";
export const kokoroLanguages = [
  ...new Set(assets.voices.map((voice) => voice.language)),
];
export const kokoroModelFiles = ["model.onnx", "voices.bin", "tokens.txt"];
const firstMaleSpeaker = 5;
const speakerSlots = 10;
const sampleRate = 24_000;

export function kokoroSpeakers(language: string) {
  if (!kokoroLanguages.includes(language)) return;
  const names = Array<string>(speakerSlots).fill("");
  for (const voice of assets.voices)
    if (voice.language === language) names[voice.speaker] = voice.name;
  return names;
}

export function kokoroSpeakerId(language: string, speaker: number) {
  const names = kokoroSpeakers(language);
  if (!names) return;
  const slot = names[speaker]
    ? speaker
    : speaker >= firstMaleSpeaker && names[firstMaleSpeaker]
      ? firstMaleSpeaker
      : 0;
  return assets.voices.findIndex(
    (voice) => voice.language === language && voice.speaker === slot,
  );
}

function encodeModelProperty(key: string, content: string) {
  const modelPropertyTag = 114;
  const keyTag = 10;
  const contentTag = 18;
  const entryBytes = 4 + key.length + content.length;
  return Buffer.concat([
    Buffer.from([modelPropertyTag, entryBytes, keyTag, key.length]),
    Buffer.from(key),
    Buffer.from([contentTag, content.length]),
    Buffer.from(content),
  ]);
}

export const sherpaMetadata = Buffer.concat(
  Object.entries({
    model_type: "kokoro",
    version: "2",
    style_dim: "510,1,256",
    n_speakers: String(assets.voices.length),
    sample_rate: String(sampleRate),
  }).map(([key, content]) => encodeModelProperty(key, content)),
);

const requiredFiles = {
  "model.onnx": assets.model.bytes + sherpaMetadata.length,
  "voices.bin": assets.voices.reduce((sum, voice) => sum + voice.bytes, 0),
  "tokens.txt": Buffer.byteLength(assets.tokens),
  "espeak-ng.js": 841996,
  "espeak-ng.data": 24014553,
  ready: Buffer.byteLength(assets.revision),
};

export function kokoroInstalled(directory: string) {
  return Object.entries(requiredFiles).every(
    ([file, bytes]) =>
      statSync(join(directory, file), { throwIfNoEntry: false })?.size ===
      bytes,
  );
}

export async function hasKokoroAudio(file: string) {
  const wave = readWavPcm(Buffer.from(await Bun.file(file).arrayBuffer()));
  return (
    wave?.sampleRate === sampleRate &&
    wave.bytesPerSampleFrame === 2 &&
    wave.samples.some((byte) => byte !== 0)
  );
}

export const phonemizerChecksum =
  "3502d997af2640e54518a06845776c8507bfeebd8ff75f80176370e35de9896b";

const installedChecksums = {
  "espeak-ng.js": phonemizerChecksum,
  "espeak-ng.data":
    "f7f8eff5685c709db9dae81e88a0e0556867d60514f7308ae99e0579369397b5",
  "tokens.txt":
    "6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425",
  "voices.bin":
    "4d30eaf0e036efbb5b2da52934ceb144e8c900d7a97836b1fe79d6b29be90cf3",
  "model.onnx":
    "4b1cf41cf4bd3ae3fa84687b16dcf70093fa697bb8bf95c73a77b4648332cdf5",
};

export async function verifyInstalledKokoro(directory: string) {
  for (const [file, expected] of Object.entries(installedChecksums)) {
    const checksum = new Bun.CryptoHasher("sha256");
    const reader = Bun.file(join(directory, file)).stream().getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      checksum.update(chunk);
    }
    if (checksum.digest("hex") !== expected) {
      await rm(join(directory, "ready"), { force: true });
      return false;
    }
  }
  return true;
}
