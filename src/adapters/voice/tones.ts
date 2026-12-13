import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playerCommand, voiceSetting, wav } from "./voice";
import { namedTool } from "../process/process-name";

const RATE = 16000;
const configuredToneLevel = () => (voiceSetting("tones") ? voiceSetting("toneLevel") : 0);

export function tone(frequencyHz: number, durationMs: number, peak = configuredToneLevel()) {
  const sampleCount = Math.round((RATE * durationMs) / 1000);
  const fadeSamples = RATE / 100;
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index++) {
    const envelope = Math.min(1, index / fadeSamples, (sampleCount - 1 - index) / fadeSamples);
    pcm.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * frequencyHz * index) / RATE) * peak * envelope * 32767),
      index * 2,
    );
  }
  return pcm;
}
const silence = (ms: number) => Buffer.alloc(Math.round((RATE * ms) / 1000) * 2);

function hum(startHz: number, endHz: number, durationMs: number, peak: number) {
  const sampleCount = Math.round((RATE * durationMs) / 1000);
  const pcm = Buffer.alloc(sampleCount * 2);
  let phase = 0;
  for (let index = 0; index < sampleCount; index++) {
    const progress = index / (sampleCount - 1);
    const frequency = startHz + (endHz - startHz) * progress;
    phase += (2 * Math.PI * frequency) / RATE;
    const envelope = Math.sin(Math.PI * progress) ** 0.75;
    const nasal = 0.65 * Math.sin(phase) + 0.25 * Math.sin(2 * phase) + 0.1 * Math.sin(3 * phase);
    pcm.writeInt16LE(Math.round(nasal * envelope * peak * 32767), index * 2);
  }
  return pcm;
}

export const tones = {
  ring: (peak = configuredToneLevel()) => ({ pcm: tone(425, 1000, peak), pauseMs: 4000 }),
  answer: (peak = configuredToneLevel()) => ({
    pcm: Buffer.concat([tone(660, 90, peak), silence(40), tone(880, 140, peak)]),
    pauseMs: 0,
  }),
  listening: (peak = configuredToneLevel()) => ({
    pcm: Buffer.concat([hum(190, 174, 105, peak * 0.65), silence(18), hum(200, 238, 150, peak * 0.8)]),
    pauseMs: 0,
  }),
  thinking: (peak = configuredToneLevel()) => ({
    pcm: Buffer.concat([tone(494, 80, peak * 0.55), silence(36), tone(622, 105, peak * 0.45)]),
    pauseMs: 0,
  }),
  hangup: (peak = configuredToneLevel()) => ({
    pcm: Buffer.concat([
      tone(425, 250, peak),
      silence(250),
      tone(425, 250, peak),
      silence(250),
      tone(425, 250, peak),
    ]),
    pauseMs: 0,
  }),
};
export type ToneName = keyof typeof tones;

export interface Tone {
  done: Promise<void>;
  stop(shouldCutPlayback?: boolean): void;
}

export function playTone(name: ToneName, loop = false, peak = configuredToneLevel()): Tone {
  const { pcm, pauseMs } = tones[name](peak);
  let isStopped = false;
  let child: ChildProcess | undefined;
  let interruptPause: (() => void) | undefined;
  const done = (async () => {
    if (!peak) return;
    const directory = await mkdtemp(join(tmpdir(), "codebun-tone-"));
    try {
      const file = join(directory, `${name}.wav`);
      await writeFile(file, wav(pcm, RATE), { mode: 0o600 });
      const command = playerCommand(file);
      const player = command && namedTool("codebun-audio", command);
      while (player && !isStopped) {
        await new Promise<void>((resolve) => {
          child = spawn(player.cmd[0]!, player.cmd.slice(1), { argv0: player.argv0, stdio: "ignore" });
          child.once("error", () => resolve());
          child.once("close", () => resolve());
        });
        child = undefined;
        if (!loop) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pauseMs);
          interruptPause = () => {
            clearTimeout(timer);
            resolve();
          };
          if (isStopped) interruptPause();
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })().catch(() => {});
  return {
    done,
    stop(shouldCutPlayback) {
      isStopped = true;
      interruptPause?.();
      if (shouldCutPlayback) child?.kill();
    },
  };
}
