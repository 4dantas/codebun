import { test, expect } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loudness } from "../src/adapters/voice/voice";
import { playTone, tone, tones } from "../src/adapters/voice/tones";

test("the ringback is 425 Hz for a second with four of silence, at a modest level and without clicks", () => {
  const { pcm, pauseMs } = tones.ring();
  expect(pcm.length).toBe(16000 * 2);
  expect(pauseMs).toBe(4000);
  let positiveZeroCrossings = 0;
  for (let index = 1; index < 16000; index++)
    if (pcm.readInt16LE((index - 1) * 2) < 0 && pcm.readInt16LE(index * 2) >= 0) positiveZeroCrossings++;
  expect(Math.abs(positiveZeroCrossings - 425)).toBeLessThanOrEqual(1);
  expect(loudness(pcm)).toBeGreaterThan(0.07);
  expect(loudness(pcm)).toBeLessThan(0.1);
  expect(Math.abs(pcm.readInt16LE(0))).toBeLessThan(50);
  expect(Math.abs(pcm.readInt16LE(pcm.length - 2))).toBeLessThan(50);
  expect(loudness(tone(425, 100, 0))).toBe(0);
  for (const name of ["answer", "listening", "thinking", "hangup"] as const) {
    const toneSample = tones[name]();
    expect(toneSample.pauseMs).toBe(0);
    expect(toneSample.pcm.length).toBeLessThan(16000 * 2 * 1.5);
    expect(loudness(toneSample.pcm)).toBeGreaterThan(0.02);
  }
});

test.skipIf(process.platform !== "linux")(
  "a ring lets the burst that is sounding end, is cut only when asked, and stops at once between bursts",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-tones-"));
    const originalPath = process.env.PATH;
    try {
      const playbackLog = join(directory, "played");
      await writeFile(join(directory, "pw-play"), `#!/bin/sh\necho "$1" >> "${playbackLog}"\nexec /usr/bin/sleep 0.4\n`);
      await chmod(join(directory, "pw-play"), 0o755);
      process.env.PATH = directory;
      const measureRingStop = async (stopAfter: number, shouldCutPlayback?: boolean) => {
        const startedAt = Date.now();
        const ring = playTone("ring", true);
        await Bun.sleep(stopAfter);
        ring.stop(shouldCutPlayback);
        await ring.done;
        return Date.now() - startedAt;
      };
      expect(await measureRingStop(150)).toBeGreaterThanOrEqual(380);
      expect(await measureRingStop(150, true)).toBeLessThan(330);
      const stopDuringPauseMs = await measureRingStop(600);
      expect(stopDuringPauseMs).toBeLessThan(800);
      const playedFiles = (await Bun.file(playbackLog).text()).trim().split("\n");
      expect(playedFiles).toHaveLength(3);
      expect(await Bun.file(playedFiles[0]!).exists()).toBe(false);
      process.env.PATH = join(directory, "nothing");
      await playTone("answer").done;
    } finally {
      process.env.PATH = originalPath;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("tone volume is passed to each playback independently", async () => {
  expect(loudness(tone(425, 100, 0))).toBe(0);
  await playTone("answer", false, 0).done;
  expect(loudness(tone(425, 1000, 0.5))).toBeGreaterThan(0.3);
  expect(loudness(tones.ring(0).pcm)).toBe(0);
  expect(loudness(tones.listening(0).pcm)).toBe(0);
  expect(loudness(tones.thinking(0).pcm)).toBe(0);
});
