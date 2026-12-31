import { voiceSetting } from "./voice-settings";

export const PCM_SAMPLE_RATE = 16000;
export const PCM_FRAME_MS = 20;
export const PCM_FRAME_BYTES = ((PCM_SAMPLE_RATE * PCM_FRAME_MS) / 1000) * 2;

const riffHeaderBytes = 12;
const riffChunkHeaderBytes = 8;
const pcmFormatBytes = 16;
const linearPcmFormatCode = 1;
const pcmSampleBits = 16;
const pcmSampleBytes = 2;
const millisecondsPerSecond = 1000;
const voiceLevelGain = 2.5;

export function wav(pcm: Buffer, rate = PCM_SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function loudness(pcm: Buffer) {
  const sampleCount = pcm.length >> 1;
  let sumOfSquares = 0;
  for (let index = 0; index < sampleCount; index++) {
    const sample = pcm.readInt16LE(index * 2) / 32768;
    sumOfSquares += sample * sample;
  }
  return sampleCount ? Math.sqrt(sumOfSquares / sampleCount) : 0;
}

function findWavChunk(wave: Buffer, chunkId: string, riffEnd: number) {
  for (
    let offset = riffHeaderBytes;
    offset + riffChunkHeaderBytes <= riffEnd;
  ) {
    const chunkSize = wave.readUInt32LE(offset + 4);
    const chunkStart = offset + riffChunkHeaderBytes;
    const chunkEnd = chunkStart + chunkSize;
    if (chunkEnd > riffEnd) return undefined;
    if (wave.toString("latin1", offset, offset + 4) === chunkId)
      return wave.subarray(chunkStart, chunkEnd);
    offset = chunkEnd + (chunkSize % 2);
  }
  return undefined;
}

function isRiffWave(wave: Buffer) {
  return (
    wave.length >= riffHeaderBytes &&
    wave.toString("latin1", 0, 4) === "RIFF" &&
    wave.toString("latin1", 8, riffHeaderBytes) === "WAVE"
  );
}

function isSupportedPcmFormat(format: Buffer) {
  return (
    format.length >= pcmFormatBytes &&
    format.readUInt16LE(0) === linearPcmFormatCode &&
    format.readUInt16LE(14) === pcmSampleBits
  );
}

export function readWavPcm(wave: Buffer) {
  if (!isRiffWave(wave)) return undefined;
  const riffEnd = riffChunkHeaderBytes + wave.readUInt32LE(4);
  if (riffEnd > wave.length) return undefined;
  const format = findWavChunk(wave, "fmt ", riffEnd);
  const samples = findWavChunk(wave, "data", riffEnd);
  if (!format || !samples || !isSupportedPcmFormat(format)) return undefined;
  const channelCount = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  if (!channelCount || !sampleRate) return undefined;
  return {
    samples,
    sampleRate,
    bytesPerSampleFrame: channelCount * pcmSampleBytes,
  };
}

export function wavLoudnessEnvelope(wave: Buffer, frameMs: number) {
  const pcm = readWavPcm(wave);
  if (!pcm || !Number.isFinite(frameMs) || frameMs <= 0) return undefined;
  const { samples, sampleRate, bytesPerSampleFrame } = pcm;
  const samplesPerFrame = Math.max(
    1,
    Math.round((frameMs * sampleRate) / millisecondsPerSecond),
  );
  const sampleFrameCount = Math.floor(samples.length / bytesPerSampleFrame);
  const sampleEnd = sampleFrameCount * bytesPerSampleFrame;
  const frameBytes = samplesPerFrame * bytesPerSampleFrame;
  const levels: number[] = [];
  for (let offset = 0; offset < sampleEnd; offset += frameBytes) {
    const frame = samples.subarray(
      offset,
      Math.min(offset + frameBytes, sampleEnd),
    );
    levels.push(Math.min(1, Math.sqrt(loudness(frame)) * voiceLevelGain));
  }
  return {
    levels,
    durationMs: (sampleFrameCount * millisecondsPerSecond) / sampleRate,
    frameMs: (samplesPerFrame * millisecondsPerSecond) / sampleRate,
  };
}

export function recognitionAudio(pcm: Buffer) {
  let peak = 0;
  for (let index = 0; index + 1 < pcm.length; index += 2)
    peak = Math.max(peak, Math.abs(pcm.readInt16LE(index)));
  if (!peak) return pcm;
  const gain = Math.min(8, (32767 * 0.8) / peak);
  if (gain <= 1) return pcm;
  const audio = Buffer.alloc(pcm.length);
  for (let index = 0; index + 1 < pcm.length; index += 2)
    audio.writeInt16LE(Math.round(pcm.readInt16LE(index) * gain), index);
  return audio;
}

const speechStartFrames = 5;
const speechResumeFrames = 2;
const minimumSpeechForAcknowledgementMs = 1800;
const acknowledgementPauseMs = 360;
const acknowledgementWindowMs = 320;
const hesitationGraceMs = 600;
const continuationSpeechMs = 320;

export class Segmenter {
  heard = false;
  private speechFrames = 0;
  private continuationUntilFrame = 0;
  private consecutiveSpeechFrames = 0;
  private consecutiveQuietFrames = 0;
  constructor(
    private threshold = voiceSetting("sensitivity"),
    private silenceMs = voiceSetting("silenceMs"),
  ) {}

  expectContinuation() {
    this.continuationUntilFrame = this.speechFrames + continuationSpeechMs / PCM_FRAME_MS;
  }

  private get isAwaitingContinuation() {
    return this.speechFrames < this.continuationUntilFrame;
  }

  private get pauseLimitMs() {
    return this.silenceMs + (this.isAwaitingContinuation ? hesitationGraceMs : 0);
  }

  private get hasSaidEnoughToAcknowledge() {
    return (
      this.speechFrames * PCM_FRAME_MS >= minimumSpeechForAcknowledgementMs ||
      this.isAwaitingContinuation
    );
  }

  get isListeningPause() {
    const quietMs = this.consecutiveQuietFrames * PCM_FRAME_MS;
    return (
      this.heard &&
      this.hasSaidEnoughToAcknowledge &&
      quietMs >= acknowledgementPauseMs &&
      quietMs + acknowledgementWindowMs <= this.pauseLimitMs
    );
  }

  push(level: number) {
    const isSpeech = level > this.threshold;
    this.consecutiveSpeechFrames = isSpeech
      ? this.consecutiveSpeechFrames + 1
      : 0;
    if (!this.heard && this.consecutiveSpeechFrames >= speechStartFrames) {
      this.heard = true;
      this.speechFrames = speechStartFrames - 1;
    }
    if (!this.heard) return false;
    if (isSpeech) {
      this.speechFrames++;
      if (this.consecutiveSpeechFrames >= speechResumeFrames)
        this.consecutiveQuietFrames = 0;
      return false;
    }
    this.consecutiveQuietFrames++;
    return this.consecutiveQuietFrames * PCM_FRAME_MS >= this.pauseLimitMs;
  }
}
