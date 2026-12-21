import { expect, test } from "bun:test";
import { IsolatedDesktop } from "../src/host/live/isolated-desktop";

class ControlledDesktop extends IsolatedDesktop {
  captures = 0;
  delay = 0;
  nextFrame: string | undefined;
  retryCounts: number[] = [];

  constructor() {
    super("local");
  }

  protected override retryDelayMs(failureCount: number) {
    this.retryCounts.push(failureCount);
    return this.delay;
  }

  protected override async captureScreen() {
    this.captures++;
    return this.nextFrame;
  }

  delayFor(failureCount: number) {
    return super.retryDelayMs(failureCount);
  }
}

const target = { conversationId: "conversation", taskId: "task" };

test("default capture retries back off up to thirty seconds", () => {
  const desktop = new ControlledDesktop();
  expect([1, 2, 3, 4, 5, 6, 7].map((count) => desktop.delayFor(count))).toEqual(
    [1000, 2000, 4000, 8000, 15000, 30000, 30000],
  );
});

test("keeps the last frame across transient capture failures and waits during backoff", async () => {
  const desktop = new ControlledDesktop();
  desktop.nextFrame = "frame-one";
  expect(await desktop.frame(target)).toMatchObject({
    state: "live",
    desktop: true,
    streamId: desktop.id,
    sequence: 1,
    jpeg: "frame-one",
    width: 1024,
    height: 640,
    controlled: false,
    remote: false,
  });
  const unchanged = await desktop.frame({
    ...target,
    streamId: desktop.id,
    after: 1,
  });
  expect(unchanged).toMatchObject({ state: "live", sequence: 1 });
  expect(unchanged).not.toHaveProperty("jpeg");
  desktop.nextFrame = undefined;
  for (const failure of [1, 2, 3]) {
    const retained = await desktop.frame({
      ...target,
      streamId: desktop.id,
      after: 1,
    });
    expect(retained).toMatchObject({ state: "live", sequence: 1 });
    expect(retained).not.toHaveProperty("jpeg");
    expect(desktop.retryCounts).toContain(failure);
  }
  expect(
    await desktop.frame({ ...target, streamId: desktop.id, after: 1 }),
  ).toEqual({ state: "waiting", desktop: true });
  expect(desktop.retryCounts).toEqual([1, 2, 3, 4]);
  desktop.nextFrame = "frame-two";
  expect(await desktop.frame(target)).toMatchObject({
    state: "live",
    sequence: 2,
    jpeg: "frame-two",
  });
  desktop.nextFrame = undefined;
  desktop.delay = 60_000;
  expect(await desktop.frame(target)).toMatchObject({
    state: "live",
    sequence: 2,
    jpeg: "frame-two",
  });
  expect(desktop.retryCounts).toEqual([1, 2, 3, 4, 1]);
  const capturesDuringBackoff = desktop.captures;
  expect(await desktop.frame(target)).toMatchObject({
    state: "live",
    sequence: 2,
    jpeg: "frame-two",
  });
  expect(desktop.captures).toBe(capturesDuringBackoff);
});

test("closing stops capture requests", async () => {
  const desktop = new ControlledDesktop();
  desktop.nextFrame = "frame-one";
  expect((await desktop.frame(target)).state).toBe("live");
  desktop.close();
  expect(await desktop.frame(target)).toEqual({ state: "closed" });
  expect(desktop.captures).toBe(1);
});
