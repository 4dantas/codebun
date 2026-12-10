import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultInterface,
  launchNative,
  notifyStartFailure,
  startNative,
} from "./native";
import type { NativeWindowPorts } from "./windows/native-window";
import type { WindowIntent } from "./windows/window";

const linux = process.platform === "linux" ? test : test.skip;

function createNativeAppFixture() {
  const openedIntents: WindowIntent[] = [];
  const closeByWindowId = new Map<number, () => void>();
  let ports: NativeWindowPorts | undefined;
  let lastWindowId = 0;
  const exit = Promise.withResolvers<number>();
  const activationStops = { count: 0 };
  const start = (stopActivation: () => Promise<void>) =>
    startNative({
      exit: exit.resolve,
      stopActivation: async () => {
        activationStops.count++;
        await stopActivation();
      },
      create: async (intent, windowPorts, closed) => {
        ports = windowPorts;
        openedIntents.push(intent);
        const id = ++lastWindowId;
        closeByWindowId.set(id, () => closed(id));
        return {
          id,
          requestClose: () => closeByWindowId.get(id)!(),
          dispose: async () => {},
        };
      },
    });
  return {
    openedIntents,
    closeByWindowId,
    exit: exit.promise,
    activationStops,
    start,
    ports: () => ports!,
  };
}

linux(
  "one owner per session: a second launch opens its window in the first, New window adds one, closing all exits",
  async () => {
    const home = await mkdtemp("/tmp/cb-native-");
    const address = () => join(home, "app");
    const fixture = createNativeAppFixture();
    try {
      const app = await launchNative(["/tmp"], {}, fixture.start, address);
      expect(app).not.toBe("forwarded");
      const secondLaunch = await launchNative(
        [],
        { CODEBUN_WELCOME: "1" },
        fixture.start,
        address,
      );
      expect(secondLaunch).toBe("forwarded");
      await fixture.ports().newWindow("/srv/project");
      expect(fixture.openedIntents).toEqual([
        { workspace: "/tmp", welcome: false, launchDirectory: undefined },
        { welcome: true, launchDirectory: undefined },
        { workspace: "/srv/project", welcome: false },
      ]);
      fixture.closeByWindowId.get(1)!();
      fixture.closeByWindowId.get(3)!();
      expect(fixture.activationStops.count).toBe(0);
      fixture.closeByWindowId.get(2)!();
      expect(await fixture.exit).toBe(0);
      expect(fixture.activationStops.count).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("quitting asks every window to close", async () => {
  const fixture = createNativeAppFixture();
  const app = fixture.start(async () => {});
  await app.open({ welcome: true });
  await app.open({ welcome: true });
  app.requestQuit();
  expect(await fixture.exit).toBe(0);
});

test("the interface comes from the install folder, else this tree's build, and the env wins", () => {
  const defaultUi = defaultInterface(
    {},
    join(import.meta.dir, "no-such-install/bun"),
  );
  expect(defaultUi.command[0]).toMatch(/native\/\.out\/codebun-ui(-release)?$/);
  expect(defaultUi.env).toEqual({ CODEBUN_UI_ASSETS: undefined });
  expect(
    defaultInterface({
      CODEBUN_UI_BIN: "/x/ui",
      CODEBUN_UI_ASSETS: "/x/assets",
    }),
  ).toEqual({
    command: ["/x/ui"],
    env: { CODEBUN_UI_ASSETS: "/x/assets" },
  });
});

test("the start failure notice uses notify-send, else zenity, and says how to see the error", () => {
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => ({
    unref() {},
  })) as unknown as typeof Bun.spawn);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    notifyStartFailure({ LANG: "pt_BR.UTF-8" }, (name) => `/bin/${name}`);
    notifyStartFailure({}, (name) =>
      name === "zenity" ? "/bin/zenity" : null,
    );
    notifyStartFailure({}, () => null);
    const commands = spawnSpy.mock.calls.map(
      (call) => call[0] as unknown as string[],
    );
    expect(commands.map((command) => command[0])).toEqual([
      "/bin/notify-send",
      "/bin/zenity",
    ]);
    for (const command of commands)
      expect(command.join(" ")).toMatch(/(Rode|Run) codebun/);
  } finally {
    spawnSpy.mockRestore();
    errorSpy.mockRestore();
  }
});
