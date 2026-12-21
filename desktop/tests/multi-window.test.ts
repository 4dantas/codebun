import { expect, spyOn, test } from "bun:test";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { ControlServer } from "../../src/adapters/mcp/control";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { WindowManager } from "../src/host/windows/window-manager";
import { newWindowIntent } from "../src/host/windows/window";
import type {
  BackgroundInput,
  BackgroundResult,
  HostContext,
} from "../src/features/api/host";
import { defineFeature } from "../src/features/api/manifest";
import type { Events, TerminalInfo } from "../src/contracts/protocol";

const barrier = () => Promise.withResolvers<void>();
const pluginId = "window-fixture";

function makeWindow(
  harness: Awaited<ReturnType<typeof fixture>>,
  launch = { workspace: harness.repo as string | undefined },
) {
  const events: { name: keyof Events; payload: unknown }[] = [];
  const reports: string[] = [];
  const notifications: string[] = [];
  const native = fakeAdapters();
  const delayedDispose = barrier();
  let slow = false;
  let context!: HostContext;
  let disposeCount = 0;
  let micCancelled = 0;
  let terminalClosed = 0;
  let speechStops = 0;
  const host = new Host({
    statePath: join(harness.directory, "state/db"),
    ...launch,
    native,
    invocation: { command: "true", args: [] },
    version: "test",
    emit: (name, payload) => {
      events.push({ name, payload });
    },
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    newWindow: () => {},
    openExternal: () => {},
    rtk: { executable: null, home: harness.directory },
    reportError: (operation, error) => {
      reports.push(`${operation}: ${error}`);
    },
    notifications: {
      publish: ({ body }) => {
        notifications.push(body);
      },
    },
    terminals: (data) => {
      let openTerminal: TerminalInfo | undefined;
      const exited = Promise.withResolvers<number>();
      return {
        list: () => (openTerminal ? [openTerminal] : []),
        open(spec) {
          openTerminal = { id: "terminal", title: spec.title, kind: spec.kind };
          return { terminal: openTerminal, exited: exited.promise };
        },
        attach: () => "",
        reveal: () => true,
        write: (id, text) => {
          if (openTerminal) data(id, text);
        },
        resize: () => {},
        close: () => {},
        closeAll() {
          openTerminal = undefined;
          terminalClosed++;
          exited.resolve(0);
        },
      };
    },
    voice: {
      voiceSupported: () => true,
      voiceInstalled: () => true,
      kokoroState: () => undefined,
      warmSpeech: () => {},
      stopSpeechEngine: () => {
        speechStops++;
      },
      tone: () => ({ done: Promise.resolve(), stop: () => {} }),
      speak: () => {
        const spoken = barrier();
        return { done: spoken.promise, stop: spoken.resolve };
      },
      startDictation: async (options) => {
        options?.onLevel?.(0.5);
        return {
          stop: async () => "fixture",
          cancel: () => {
            micCancelled++;
          },
          text: new Promise(() => {}),
        };
      },
    },
    plugins: [
      {
        manifest: defineFeature({
          id: pluginId,
          name: { pt: "Fixture", en: "Fixture" },
        }),
        service: async () => ({
          default: (port) => {
            context = port;
            return {
              handlers: {
                ping: () => "pong",
                background: (input: BackgroundInput) => port.background(input),
                broken: () => {
                  port.conversation.onChange(() => {
                    throw new Error("sync failure");
                  });
                  port.conversation.onChange(async () => {
                    throw new Error("async failure");
                  });
                },
              },
              dispose: async () => {
                disposeCount++;
                if (slow) await delayedDispose.promise;
              },
            };
          },
        }),
      },
    ],
  });
  return {
    host,
    events,
    native,
    reports,
    notifications,
    plugin: (name: string, input?: unknown) =>
      host.handlers.plugin({ id: pluginId, name, input }),
    late: () =>
      context.callback?.(() => {
        throw new Error("late callback");
      }),
    holdDisposal: () => {
      slow = true;
    },
    releaseDisposal: delayedDispose.resolve,
    disposalCount: () => disposeCount,
    micCancelled: () => micCancelled,
    terminalClosed: () => terminalClosed,
    speechStops: () => speechStops,
  };
}

async function setup() {
  const harness = await fixture();
  const A = makeWindow(harness);
  const B = makeWindow(harness);
  const store = new Store(join(harness.directory, "state/db"));
  try {
    store.setPreference("engine-connected:codex", "1");
    store.setPreference("locale", "pt");
  } finally {
    store.close();
  }
  await Promise.all([A.host.start(), B.host.start()]);
  await Promise.all([
    A.host.handlers.ready(undefined),
    B.host.handlers.ready(undefined),
  ]);
  return {
    f: harness,
    A,
    B,
    done: async () => {
      A.releaseDisposal();
      B.releaseDisposal();
      await Promise.all([A.host.shutdown(), B.host.shutdown()]);
      await harness.cleanup();
    },
  };
}

function bridge(window: ReturnType<typeof makeWindow>) {
  const core = window.host.core;
  return core.bridgeFor!(core.main).env!;
}

function mcp(socketPath: string, token: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath, () =>
      socket.write(JSON.stringify({ method: "get_context", token }) + "\n"),
    );
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("end", () => resolve(JSON.parse(text)));
    socket.on("error", reject);
  });
}

for (const order of ["A", "B"] as const) {
  test(`closing ${order} twice leaves the other host's PTY, MCP, mic and plugin alive`, async () => {
    const windows = await setup();
    const first = windows[order];
    const other = order === "A" ? windows.B : windows.A;
    try {
      expect(first.host.core.conversation.id).not.toBe(
        other.host.core.conversation.id,
      );
      expect(
        first.host
          .sessionList()
          .find((row) => row.id === other.host.core.conversation.id)?.heldElsewhere,
      ).toBe(true);
      const firstBridge = bridge(first);
      const otherBridge = bridge(other);
      const otherSocket = otherBridge.CODEBUN_CONTROL_SOCKET!;
      if (process.platform === "win32") {
        expect(otherSocket).toStartWith("\\\\.\\pipe\\codebun-control-");
      } else {
        expect((await stat(otherSocket)).mode & 0o777).toBe(0o600);
        expect((await stat(dirname(otherSocket))).mode & 0o777).toBe(0o700);
      }
      expect(firstBridge.CODEBUN_CONTROL_SOCKET).not.toBe(
        otherSocket,
      );
      expect(firstBridge.CODEBUN_CONTROL_TOKEN).not.toBe(
        otherBridge.CODEBUN_CONTROL_TOKEN,
      );
      expect(
        await mcp(
          otherSocket,
          firstBridge.CODEBUN_CONTROL_TOKEN!,
        ),
      ).toHaveProperty("error");
      expect(
        await mcp(
          otherSocket,
          otherBridge.CODEBUN_CONTROL_TOKEN!,
        ),
      ).toHaveProperty("result");

      for (const locale of ["es", "fr", "de", "en"] as const) {
        first.host.handlers.setLocale({ locale });
        expect(other.host.snapshot().locale).toBe(locale);
        const preferences = new Store(join(windows.f.directory, "state/db"));
        try {
          expect(preferences.preference("locale")).toBe(locale);
        } finally {
          preferences.close();
        }
        await until(() =>
          other.events.some(
            ({ name, payload }) =>
              name === "snapshot" &&
              (payload as { locale?: string }).locale === locale,
          ),
        );
      }
      first.host.handlers.setUnsavedFileCount({ count: 1 });
      expect(first.host.closeRequest()).toBe(false);
      expect(
        first.events.filter(({ name }) => name === "closeRequested"),
      ).toHaveLength(1);
      expect(
        other.events.filter(({ name }) => name === "closeRequested"),
      ).toHaveLength(0);
      first.host.handlers.setUnsavedFileCount({ count: 0 });

      for (const window of [first, other]) {
        await window.host.handlers.dictationStart(undefined);
        window.host.handlers.terminalOpen({ cols: 80, rows: 24 });
        window.host.handlers.terminalWrite({
          id: "terminal",
          inputText: window === first ? "first" : "other",
        });
      }
      expect(
        first.events.some(
          ({ name, payload }) =>
            name === "terminalData" &&
            (payload as { outputText: string }).outputText === "other",
        ),
      ).toBe(false);
      expect(
        other.events.some(
          ({ name, payload }) =>
            name === "terminalData" &&
            (payload as { outputText: string }).outputText === "other",
        ),
      ).toBe(true);

      await first.plugin("broken");
      first.host.core.notify();
      await until(() => first.reports.length === 2);
      expect(other.reports).toEqual([]);

      const firstId = first.host.core.conversation.id;
      first.holdDisposal();
      const closing = first.host.shutdown();
      expect(first.host.shutdown()).toBe(closing);
      await until(() => first.disposalCount() === 1);
      first.late();
      expect(first.reports).toHaveLength(2);
      expect(first.terminalClosed()).toBe(1);
      expect(first.micCancelled()).toBe(1);
      expect(other.micCancelled()).toBe(0);
      expect(other.terminalClosed()).toBe(0);
      expect(
        other.host.sessionList().find((row) => row.id === firstId)?.heldElsewhere,
      ).toBe(true);
      expect(await other.plugin("ping")).toBe("pong");
      expect(
        await mcp(
          otherBridge.CODEBUN_CONTROL_SOCKET!,
          otherBridge.CODEBUN_CONTROL_TOKEN!,
        ),
      ).toHaveProperty("result");
      other.host.handlers.terminalWrite({
        id: "terminal",
        inputText: "after close",
      });
      expect(
        other.events.some(
          ({ name, payload }) =>
            name === "terminalData" &&
            (payload as { outputText: string }).outputText === "after close",
        ),
      ).toBe(true);
      other.host.setFocused(false);
      await other.host.core.submitMessage("Still working");
      expect(other.native.codex.sessions[0]?.prompts).toEqual([
        expect.stringContaining("Still working"),
      ]);
      await until(() => other.notifications.length > 0);
      expect(first.notifications).toEqual([]);

      first.releaseDisposal();
      await closing;
      await expect(
        mcp(
          firstBridge.CODEBUN_CONTROL_SOCKET!,
          firstBridge.CODEBUN_CONTROL_TOKEN!,
        ),
      ).rejects.toThrow();
      await other.host.handlers.dictationCancel(undefined);
      await other.host.handlers.sessionOpen({ id: firstId });
      expect(other.host.core.conversation.id).toBe(firstId);
    } finally {
      await windows.done();
    }
  });
}

test("each window retains its own call after the other hangs up", async () => {
  const windows = await setup();
  try {
    const settings = windows.A.host.handlers.voiceSettings({ speaker: 7 });
    expect(settings).toMatchObject({ speaker: 7 });
    windows.A.host.handlers.callStart(undefined);
    windows.B.host.handlers.callStart(undefined);
    await until(
      () =>
        windows.A.host.snapshot().voice.call?.state === "speaking" &&
        windows.B.host.snapshot().voice.call?.state === "speaking",
    );
    await windows.B.host.shutdown();
    expect(windows.B.speechStops()).toBeGreaterThan(0);
    expect(windows.A.speechStops()).toBe(0);
    expect(windows.A.host.snapshot().voice.call?.state).toBe("speaking");
    expect(windows.A.host.handlers.voiceSettings(undefined)).toMatchObject({
      speaker: 7,
    });
  } finally {
    await windows.done();
  }
});

test("startup falls back to a new session if opening the remembered session fails outside workspace loading", async () => {
  const harness = await fixture();
  const saved = makeWindow(harness);
  const returning = makeWindow(harness, { workspace: undefined });
  const original = ControlServer.prototype.start;
  try {
    await saved.host.start();
    await saved.host.shutdown();
    const startup = spyOn(ControlServer.prototype, "start")
      .mockImplementationOnce(async () => {
        throw new Error("remembered session failed");
      })
      .mockImplementation(original);
    try {
      await returning.host.start();
      expect(returning.host.snapshot().welcome).toBe(false);
      expect(returning.host.core.conversation.workspace.id).toBe("machine");
      expect(returning.reports).toContain(
        "open remembered workspace: Error: remembered session failed",
      );
    } finally {
      startup.mockRestore();
    }
  } finally {
    await Promise.all([saved.host.shutdown(), returning.host.shutdown()]);
    await harness.cleanup();
  }
});

test("a failed coordinator shutdown releases the reservation for another window", async () => {
  const windows = await setup();
  const core = windows.A.host.core;
  const original = core.shutdown.bind(core);
  const failure = spyOn(core, "shutdown").mockImplementationOnce(async () => {
    await original();
    throw new Error("shutdown failed");
  });
  try {
    await windows.A.host.shutdown();
    expect(windows.A.reports).toContain("shutdown: Error: shutdown failed");
    await windows.B.host.handlers.sessionOpen({ id: core.conversation.id });
    expect(windows.B.host.core.conversation.id).toBe(core.conversation.id);
  } finally {
    failure.mockRestore();
    await windows.done();
  }
});

test("windows share the maintenance instance until the last host stops", async () => {
  const windows = await setup();
  const A = windows.A.host as unknown as { maintenance: object };
  const B = windows.B.host as unknown as { maintenance: object };
  try {
    expect(A.maintenance).toBe(B.maintenance);
    await windows.A.host.shutdown();
    expect(
      await windows.B.host.handlers.storageMaintenance(undefined),
    ).toHaveProperty("phase", "idle");
  } finally {
    await windows.done();
  }
});

test("global shutdown skips dirty-window vetoes, drains pending opens and finalizes once", async () => {
  const exit = Promise.withResolvers<number>();
  const starting = barrier();
  const shuttingDown = barrier();
  const disposed: number[] = [];
  let vetoes = 0;
  let finalized = 0;
  const manager = new WindowManager(
    async (intent) => {
      const id = intent.welcome ? 1 : 2;
      if (id === 2) await starting.promise;
      return {
        id,
        blocksAppUpdate: () => false,
        requestClose: () => {
          vetoes++;
        },
        async dispose() {
          disposed.push(id);
          if (id === 1) await shuttingDown.promise;
        },
      };
    },
    exit.resolve,
    () => {},
    async () => {
      finalized++;
    },
  );
  await manager.open(newWindowIntent());
  const pending = manager.open(newWindowIntent("/pending"));
  try {
    manager.forceQuit();
    manager.requestQuit();
    expect(vetoes).toBe(0);
    await expect(manager.open(newWindowIntent())).rejects.toThrow(
      "CodeBun is closing",
    );
    await until(() => disposed.includes(1));
    starting.resolve();
    await pending;
    expect(disposed).toEqual([1, 2]);
    expect(finalized).toBe(0);
    shuttingDown.resolve();
    expect(await exit.promise).toBe(0);
    expect(finalized).toBe(1);
  } finally {
    starting.resolve();
    shuttingDown.resolve();
    await pending;
  }
});

test("foreground and background race for a saved session before its control socket starts", async () => {
  const windows = await setup();
  const entered = barrier();
  const resume = barrier();
  const original = ControlServer.prototype.start;
  let fail = true;
  const old = windows.A.host.core.conversation.id;
  await windows.A.host.handlers.saveDraft({ text: "started", attachments: [] });
  await windows.A.host.handlers.sessionNew(undefined);
  const current = windows.A.host.core.conversation.id;
  const failure = spyOn(ControlServer.prototype, "start").mockImplementation(
    async function (this: ControlServer) {
      if (!fail) return original.call(this);
      entered.resolve();
      await resume.promise;
      throw new Error("control startup failed");
    },
  );
  try {
    const opening = Promise.resolve(
      windows.A.host.handlers.sessionOpen({ id: old }),
    ).catch((error) => error as Error);
    await entered.promise;
    expect(
      windows.B.host.sessionList().find((row) => row.id === old)?.heldElsewhere,
    ).toBe(true);
    const input = {
      workspace: windows.f.repo,
      sessionId: old,
      prompt: "background",
    };
    await expect(windows.B.plugin("background", input)).rejects.toMatchObject({
      code: "SESSION_OWNED",
    });
    resume.resolve();
    expect(await opening).toMatchObject({ message: "control startup failed" });
    expect(windows.A.host.core.conversation.id).toBe(current);
    expect(
      windows.B.host.sessionList().find((row) => row.id === old)?.heldElsewhere,
    ).toBe(false);
    fail = false;
    windows.B.native.codex.hold = true;
    const task = (await windows.B.plugin(
      "background",
      input,
    )) as BackgroundResult;
    await until(
      () => !!windows.B.native.codex.sessions.find((session) => session.wait),
    );
    await expect(
      windows.A.host.handlers.sessionOpen({ id: old }),
    ).rejects.toMatchObject({ code: "SESSION_OWNED" });
    expect(
      windows.B.host.sessionList().find((row) => row.id === old)?.heldElsewhere,
    ).toBe(false);
    await windows.B.host.handlers.sessionOpen({ id: old });
    expect(windows.B.host.core.conversation.id).toBe(old);
    for (const session of windows.B.native.codex.sessions)
      session.wait?.resolve({ status: "completed", text: "" });
    await task.completion;
  } finally {
    failure.mockRestore();
    resume.resolve();
    await windows.done();
  }
});

test("window manager isolates transports, reports a failed creation and waits for pending disposal only at final exit", async () => {
  const lastExit = Promise.withResolvers<number>();
  const slow = barrier();
  const creating = barrier();
  const errors: unknown[] = [];
  const manager = new WindowManager(
    async (intent, closed) => {
      if (intent.workspace === "/bad")
        throw new Error("window creation failed");
      const id = intent.welcome ? 1 : 2;
      if (id === 2) await creating.promise;
      return {
        id,
        pid: process.pid,
        rpc: {},
        blocksAppUpdate: () => false,
        requestClose: () => closed(id),
        dispose: () => (id === 1 ? slow.promise : Promise.resolve()),
      };
    },
    lastExit.resolve,
    (error) => {
      errors.push(error);
    },
  );
  const A = await manager.open(newWindowIntent());
  await expect(manager.open(newWindowIntent("/bad"))).rejects.toThrow(
    "window creation failed",
  );
  const pending = manager.open(newWindowIntent("/work"));
  A.requestClose();
  A.requestClose();
  creating.resolve();
  const B = await pending;
  expect(B.pid).toBe(A.pid);
  expect(B.rpc).not.toBe(A.rpc);
  B.requestClose();
  expect(
    await Promise.race([lastExit.promise, Bun.sleep(5).then(() => "waiting")]),
  ).toBe("waiting");
  slow.resolve();
  expect(await lastExit.promise).toBe(0);
  expect(errors).toEqual([]);
});
