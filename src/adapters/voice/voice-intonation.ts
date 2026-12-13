import { readWavPcm, wav } from "./voice-pcm";

const endingSeconds = 0.32;
const minimumVoiceSeconds = 0.12;
const minimumSampleAmplitude = 160;
const monoSampleBytes = 2;
const questionRise = 0.085;
const statementFall = -0.045;
const exclamationFall = -0.065;

function endingPitchChange(text: string) {
  const ending = text.trimEnd().replace(/["”’')\]]+$/u, "");
  if (ending.endsWith("?")) return questionRise;
  if (ending.endsWith("!")) return exclamationFall;
  if (ending.endsWith(".") && !ending.endsWith("..")) return statementFall;
  return 0;
}

function resampleEnding(samples: Buffer, start: number, end: number, change: number) {
  const sampleCount = samples.length / monoSampleBytes;
  const capacity = Math.ceil((end - start) / Math.min(1, 1 + change));
  const ending = Buffer.alloc(capacity * monoSampleBytes);
  let offset = 0;
  for (let cursor = start; cursor < end;) {
    const index = Math.floor(cursor);
    const first = samples.readInt16LE(index * monoSampleBytes);
    const next = samples.readInt16LE(Math.min(index + 1, sampleCount - 1) * monoSampleBytes);
    const sample = first + (next - first) * (cursor - index);
    offset = ending.writeInt16LE(Math.round(sample), offset);
    const progress = (cursor - start) / (end - start);
    const smooth = progress * progress * (3 - 2 * progress);
    cursor += 1 + change * smooth;
  }
  return Buffer.concat([
    samples.subarray(0, start * monoSampleBytes),
    ending.subarray(0, offset),
    samples.subarray(end * monoSampleBytes),
  ]);
}

export function shapeCallIntonation(wave: Buffer, text: string) {
  const change = endingPitchChange(text);
  if (!change) return wave;
  const pcm = readWavPcm(wave);
  if (!pcm || pcm.bytesPerSampleFrame !== monoSampleBytes) return wave;
  const { samples, sampleRate } = pcm;
  if (samples.length % monoSampleBytes) return wave;
  let end = samples.length / monoSampleBytes;
  while (end && Math.abs(samples.readInt16LE((end - 1) * monoSampleBytes)) < minimumSampleAmplitude)
    end--;
  if (end < minimumVoiceSeconds * sampleRate) return wave;
  const start = Math.max(0, end - Math.round(endingSeconds * sampleRate));
  return wav(resampleEnding(samples, start, end, change), sampleRate);
}
