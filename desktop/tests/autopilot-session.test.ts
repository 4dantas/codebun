import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Actor } from "../../src/application/actor";
import { git } from "../../src/adapters/process/process";
import { autopilotEnabledKey } from "../../src/domain/autopilot/settings";
import type { AutopilotAction } from "../../src/domain/autopilot/types";
import type { ComputerScreenshot } from "../../src/domain/computer-control/types";
import type { Permission, PermissionAnswer } from "../../src/domain/types";
import { MACHINE_WORKSPACE_ID } from "../../src/domain/workspace-scope";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import type { GuestPage } from "../src/contracts/autopilot-channel";
import type { ComputerHelperRequest } from "../src/contracts/computer-control";
import { createAutopilotController } from "../src/host/autopilot/controller";
import { ScreenVmMemoryError, type ScreenRefusal, type ScreenVm, type ScreenVms, type ScreenVmOptions, type SecretFill } from "../src/host/autopilot/screen-vm";
import type { AutopilotClock } from "../src/host/autopilot/session/clock";
import { SCREEN_SETTLE_MS } from "../src/host/computer-control/control-session";
import type { DesktopSession } from "../src/host/ports/session-port";

const screenshot = { type: "screenshot", purpose: "Ver a tela" } as const;
const harmlessClick = { type: "click", x: 10, y: 20, target: "Detalhes", purpose: "Ler detalhes", critical: false, button: "left", count: 1 } as const;
const deleteClick = { ...harmlessClick, target: "Delete", purpose: "Remover registro" };
const frame = { jpeg: "c2NyZWVu", width: 1280, height: 800 };

class TestClock implements AutopilotClock {
  settles = 0;
  private time = 1_000;
  private readonly timers = new Map<() => void, number>();

  now() { return this.time; }

  after(milliseconds: number, callback: () => void) {
    if (milliseconds === SCREEN_SETTLE_MS) {
      this.settles++;
      queueMicrotask(callback);
      return () => undefined;
    }
    this.timers.set(callback, this.time + milliseconds);
    return () => void this.timers.delete(callback);
  }

  async advance(milliseconds: number) {
    const until = this.time + milliseconds;
    for (;;) {
      const next = [...this.timers].sort((left, right) => left[1] - right[1])[0];
      if (!next || next[1] > until) break;
      const [callback, deadline] = next;
      this.time = deadline;
      this.timers.delete(callback);
      callback();
      await Promise.resolve();
    }
    this.time = until;
  }
}

class FakeScreenVm implements ScreenVm {
  private readonly lifetime = new AbortController();
  readonly ended = this.lifetime.signal;
  readonly requests: ComputerHelperRequest[] = [];
  readonly inspections: Pick<SecretFill, "origin" | "selector">[] = [];
  readonly fills: SecretFill[] = [];
  readonly imports: Record<string, string>[] = [];
  readonly scripts: string[] = [];
  page: GuestPage = { visibleOrigins: [], embeddedOrigins: [] };
  beforeScreenshot?: Promise<void>;
  beforeFill?: Promise<void>;
  beforeStop?: Promise<void>;
  showFrame?: (frame: ComputerScreenshot) => void;
  watches = 0;
  unwatches = 0;
  stops = 0;

  openHelper: ScreenVm["openHelper"] = () => ({
    request: async (request) => {
      this.requests.push(request);
      if (request.command === "start") return { screens: [{ name: "VM", isPrimary: true, x: 0, y: 0, width: frame.width, height: frame.height }] };
      if (request.command === "screenshot") {
        await this.beforeScreenshot;
        return frame;
      }
      return null;
    },
    kill() {},
  });

  watch(showFrame: (frame: ComputerScreenshot) => void) {
    this.watches++;
    this.showFrame = showFrame;
    return () => {
      this.unwatches++;
      this.showFrame = undefined;
    };
  }

  async openPage(url: string) {
    const { origin } = new URL(url);
    return this.page = { url, origin, visibleOrigins: [origin], embeddedOrigins: [] };
  }

  async readPage() { return this.page; }

  async run({ script }: { script: string }) {
    this.scripts.push(script);
    return { exitCode: 0, stdout: script, stderr: "", hasTimedOut: false, isTruncated: false };
  }

  async importFiles(files: Record<string, string>) {
    this.imports.push(files);
    return { directory: "/project" };
  }

  async exportFile(path: string) { return new TextEncoder().encode(path); }

  async inspectField(field: Pick<SecretFill, "origin" | "selector">) { this.inspections.push(field); }

  async fillSecret(fill: SecretFill) {
    this.fills.push(fill);
    await this.beforeFill;
  }

  async stop() {
    this.stops++;
    await this.beforeStop;
    this.lifetime.abort();
  }
}

function fakeVirtualMachines() {
  const starts: ScreenVmOptions[] = [];
  const machines: FakeScreenVm[] = [];
  const installs: { allowsSharedKernel?: boolean }[] = [];
  const state = {
    isReady: true,
    isMemoryLow: false,
    findRefusal: (): ScreenRefusal | undefined => undefined,
    memoryChecks: 0,
    outdated: undefined as { allowsSharedKernel: boolean } | undefined,
    beforeStart: undefined as Promise<void> | undefined,
  };
  const vms: ScreenVms = {
    setup: async () => ({ status: state.isReady ? "ready" : "needsInstall" }),
    install: async (options) => {
      installs.push(options);
      state.isReady = true;
      return { status: "ready" };
    },
    uninstall: async () => ({ status: "needsInstall" }),
    findOutdatedInstallation: async () => state.outdated,
    isMemoryLow: async () => { state.memoryChecks++; return state.isMemoryLow; },
    start: async (options) => {
      starts.push(options);
      await state.beforeStart;
      const refusal = state.findRefusal();
      if (refusal) {
        starts.splice(starts.indexOf(options), 1);
        throw new ScreenVmMemoryError(refusal);
      }
      const machine = new FakeScreenVm();
      machines.push(machine);
      return machine;
    },
    removeLeftovers: async () => {},
    forgetLogins: async () => {},
    onSetupChange: () => () => {},
  };
  return { state, starts, installs, machines, vms, vm: () => machines.at(-1)! };
}

function conversation(id: string, directory = "/project") {
  const events = new EventEmitter();
  const preferences = new Map([[autopilotEnabledKey, "1"]]);
  const main: Actor = { id: "main", engine: "codex", depth: 0, text: "", generation: 0, inbox: [], state: "running" };
  const actors = new Map([[main.id, main]]);
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<PermissionAnswer>>>();
  const permissions: Permission[] = [];
  const workspace = { id: "project", activeRootId: "root", folders: [{ id: "root", available: true, path: directory }] };
  const record = { id, mode: "auto" as "auto" | "plan", workspace };
  const environment = { mode: "standard" as "standard" | "isolated" };
  const notify = () => events.emit("change");
  const adapters = fakeAdapters();
  const core = Object.assign(events, {
    adapters, lastRecordedPromptId: 1,
    actors, main, permissions, conversation: record, notify,
    store: {
      preference: (key: string) => preferences.get(key),
      transcriptRows: () => [{ role: "user", text: "Teste o cadastro no site de desenvolvimento" }],
    },
    actor: (id: string) => actors.get(id),
    executionMode: () => environment.mode,
    identity: (actor: Actor) => ({ name: actor.name }),
    requestPermission: (actorId: string, request: Omit<Permission, "actorId">) => {
      const id = `${actorId}:${request.id}`;
      const answer = Promise.withResolvers<PermissionAnswer>();
      pending.set(id, answer);
      permissions.push({ ...request, actorId, id });
      notify();
      return answer.promise;
    },
    answer: (id: string, answer: PermissionAnswer) => {
      const index = permissions.findIndex((permission) => permission.id === id);
      if (index < 0) return;
      permissions.splice(index, 1);
      pending.get(id)?.resolve(answer);
      pending.delete(id);
      notify();
    },
  }) as unknown as DesktopSession;
  const startTurn = () => { main.busy = Promise.withResolvers<void>().promise; notify(); };
  const finishTurn = () => { main.busy = undefined; notify(); };
  startTurn();
  return { core, main, actors, record, environment, permissions, preferences, startTurn, finishTurn, adapters };
}

async function harness(directory?: string) {
  const virtual = fakeVirtualMachines();
  const clock = new TestClock();
  const controller = createAutopilotController(virtual.vms, { clock });
  await controller.refreshSetup();
  const chat = conversation("one", directory);
  const session = controller.attach(chat.core, directory ?? "/state");
  const use = (action: AutopilotAction, actorId = chat.main.id, screenName?: string) => session.perform(actorId, action, screenName);
  const screen = (screenName?: string) => session.states().find((state) => state.screenName === screenName);
  return { ...chat, ...virtual, clock, controller, session, use, screen };
}

test("availability follows readiness, installation, mode, and local editing actors", async () => {
  const lab = await harness();
  try {
    expect(lab.session.canUse(lab.main.id)).toBe(true);
    lab.environment.mode = "isolated";
    expect(lab.session.canUse(lab.main.id)).toBe(false);
    lab.environment.mode = "standard";
    lab.record.mode = "plan";
    expect(lab.session.canUse(lab.main.id)).toBe(false);
    lab.record.mode = "auto";
    lab.preferences.set(autopilotEnabledKey, "0");
    expect(lab.session.canUse(lab.main.id)).toBe(false);
    lab.preferences.set(autopilotEnabledKey, "1");
    lab.state.isReady = false;
    await lab.controller.refreshSetup();
    expect(lab.session.canUse(lab.main.id)).toBe(false);
    lab.state.isReady = true;
    await lab.controller.refreshSetup();
    const delegate: Actor = { ...lab.main, id: "delegate" };
    lab.actors.set(delegate.id, delegate);
    expect(lab.session.canUse(delegate.id)).toBe(false);
    delegate.task = { editing: true, changeSet: { worktree: "/worktree", executionRoot: "/worktree/project" } } as Actor["task"];
    expect(lab.session.canUse(delegate.id)).toBe(true);
    delegate.task!.isolated = true;
    expect(lab.session.canUse(delegate.id)).toBe(false);
    delegate.task!.isolated = false;
    delegate.task!.sshDirectory = "/elsewhere";
    expect(lab.session.canUse(delegate.id)).toBe(false);
    delegate.task!.sshDirectory = undefined;
    delegate.sideQuestion = true;
    expect(lab.session.canUse(delegate.id)).toBe(false);
  } finally {
    await lab.controller.dispose();
  }
});

function addDelegate(lab: Awaited<ReturnType<typeof harness>>, id = "delegate") {
  const delegate: Actor = {
    ...lab.main,
    id,
    busy: Promise.withResolvers<void>().promise,
    name: "Delegate",
    task: { editing: true, changeSet: { executionRoot: "/worktree/project" } } as Actor["task"],
  };
  lab.actors.set(id, delegate);
  return delegate;
}

test("agents, conversations and named screens run at the same time, one VM each", async () => {
  const lab = await harness();
  const other = conversation("two");
  const otherSession = lab.controller.attach(other.core, "/state");
  const delegate = addDelegate(lab);
  try {
    await Promise.all([
      lab.use(screenshot),
      lab.use(screenshot),
      lab.use(screenshot, lab.main.id, "Comprador"),
      lab.use(screenshot, delegate.id),
      otherSession.perform(other.main.id, screenshot),
    ]);
    expect(lab.starts).toHaveLength(4);
    expect(lab.session.states()).toMatchObject([
      { conversationId: "one", actorId: "main", agent: "Codex" },
      { conversationId: "one", actorId: "main", screenName: "Comprador" },
      { conversationId: "one", actorId: "delegate", agent: "Delegate" },
    ]);
    expect(new Set([...lab.session.states(), ...otherSession.states()].map((state) => state.id)).size).toBe(4);
    await lab.controller.set(lab.screen("Comprador")!.id, "takeControl");
    await expect(lab.use(screenshot, lab.main.id, "Comprador")).rejects.toThrow("person is controlling");
    expect(await lab.use(screenshot)).toEqual(frame);
    await lab.use({ type: "release" });
    expect(lab.session.states()).toHaveLength(2);
    expect(otherSession.states()).toHaveLength(1);
  } finally {
    await otherSession.dispose();
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("stopping a screen keeps the others on and refuses only new screens of that agent until its turn ends", async () => {
  const lab = await harness();
  const delegate = addDelegate(lab);
  try {
    await lab.use(screenshot, delegate.id);
    await lab.use(screenshot, delegate.id, "Vendedor");
    await lab.controller.set(lab.screen("Vendedor")!.id, "stop");
    expect(lab.session.states()).toHaveLength(1);
    expect(await lab.use(screenshot, delegate.id)).toEqual(frame);
    await expect(lab.use(screenshot, delegate.id, "Vendedor")).rejects.toThrow("person stopped");
    await expect(lab.use(screenshot, delegate.id, "Comprador")).rejects.toThrow("person stopped");
    expect(await lab.use(screenshot, lab.main.id)).toEqual(frame);
    await lab.controller.set(lab.session.states().find((state) => state.actorId === "main")!.id, "stop");
    const newcomer = addDelegate(lab, "newcomer");
    await expect(lab.use(screenshot, newcomer.id)).rejects.toThrow("person stopped");
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a screen that does not fit in memory turns off the least recent idle one and never one in use", async () => {
  const lab = await harness();
  const requester = conversation("two");
  const requesterSession = lab.controller.attach(requester.core, "/state");
  const refusal: ScreenRefusal = { reason: "memory", availableMiB: 5000, neededMiB: 6144 };
  try {
    await lab.use(screenshot);
    const oldest = lab.vm();
    await lab.use(screenshot, lab.main.id, "Comprador");
    const newest = lab.vm();
    lab.state.findRefusal = () => oldest.ended.aborted ? undefined : refusal;
    await expect(requesterSession.perform(requester.main.id, screenshot)).rejects.toThrow(/6144 MiB.*5000 MiB.*other screens/);
    expect([oldest.stops, newest.stops]).toEqual([0, 0]);
    lab.finishTurn();
    expect(await requesterSession.perform(requester.main.id, screenshot)).toEqual(frame);
    expect([oldest.stops, newest.stops]).toEqual([1, 0]);
    expect(lab.session.states()).toMatchObject([{ screenName: "Comprador", phase: "idle" }]);
  } finally {
    await lab.controller.dispose();
    await requesterSession.dispose();
    await lab.session.dispose();
  }
});

test("the screen used last stays on even if its own idle time ends first", async () => {
  const lab = await harness();
  try {
    lab.preferences.set("feature:autopilot:idleMinutes", "15");
    await lab.use(screenshot);
    const oldest = lab.vm();
    await lab.clock.advance(1_000);
    lab.preferences.set("feature:autopilot:idleMinutes", "2");
    await lab.use(screenshot, lab.main.id, "Comprador");
    const newest = lab.vm();
    lab.finishTurn();
    lab.state.findRefusal = () => oldest.ended.aborted || newest.ended.aborted ? undefined : { reason: "memory", availableMiB: 0, neededMiB: 1 };
    const delegate = addDelegate(lab);
    await lab.use(screenshot, delegate.id);
    expect([oldest.stops, newest.stops]).toEqual([1, 0]);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a step of a turn that ended never runs in the next one, nor turns off an idle screen", async () => {
  const lab = await harness();
  const opening = Promise.withResolvers<void>();
  const command = { type: "run", command: "echo antigo", purpose: "Rodar", background: false, timeoutSeconds: 5 } as const;
  try {
    lab.state.beforeStart = opening.promise;
    const abandoned = lab.use(command).catch((failure: unknown) => String(failure));
    lab.finishTurn();
    lab.startTurn();
    const current = lab.use(screenshot);
    opening.resolve();
    expect(await abandoned).toContain("turn has ended");
    expect(await current).toMatchObject(frame);
    expect(lab.vm().scripts).toEqual([]);

    const idle = lab.vm();
    const delegate = addDelegate(lab);
    lab.finishTurn();
    const refusing = Promise.withResolvers<void>();
    lab.state.beforeStart = refusing.promise;
    lab.state.findRefusal = () => ({ reason: "memory", availableMiB: 0, neededMiB: 1 });
    const forgotten = lab.use(command, delegate.id).catch((failure: unknown) => String(failure));
    delegate.busy = undefined;
    lab.core.notify();
    refusing.resolve();
    expect(await forgotten).toContain("turn has ended");
    expect(idle.stops).toBe(0);
    expect(lab.starts).toHaveLength(1);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a queued message is a new turn: it may open a screen the person stopped in the previous one", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    await lab.controller.set(lab.screen()!.id, "stop");
    await expect(lab.use(screenshot)).rejects.toThrow("person stopped");
    lab.main.queuedTurn = {};
    lab.core.notify();
    expect(await lab.use(screenshot)).toEqual(frame);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("only one screen at a time uses the saved logins of a project and the agent of the other is told", async () => {
  const lab = await harness();
  try {
    lab.preferences.set("feature:autopilot:keepsLogins:project", "1");
    expect(await lab.use(screenshot)).toEqual(frame);
    expect(await lab.use(screenshot, lab.main.id, "Comprador")).toMatchObject({ note: expect.stringContaining("without the saved sign-ins") });
    expect(await lab.use(screenshot, lab.main.id, "Comprador")).toEqual(frame);
    expect(lab.starts.map((options) => options.loginProfileId)).toEqual(["project", undefined]);
    await lab.controller.forgetLogins("project");
    expect(lab.session.states()).toMatchObject([{ screenName: "Comprador" }]);
    await lab.use(screenshot, lab.main.id, "Vendedor");
    expect(lab.starts.at(-1)?.loginProfileId).toBe("project");
    Object.assign(lab.record.workspace, { id: MACHINE_WORKSPACE_ID });
    lab.preferences.set("feature:autopilot:keepsLogins:root", "1");
    await lab.use(screenshot, lab.main.id, "Sem projeto");
    expect(lab.starts.at(-1)?.loginProfileId).toBe("root");
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a failed shutdown is tried again by the next request of that screen before another VM starts", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const firstVm = lab.vm();
    firstVm.beforeStop = Promise.reject(new Error("VM shutdown failed"));
    await expect(lab.use({ type: "release" })).rejects.toThrow("VM shutdown failed");
    await expect(lab.use(screenshot)).rejects.toThrow("VM shutdown failed");
    expect(firstVm.stops).toBe(2);
    expect(lab.starts).toHaveLength(1);
    firstVm.beforeStop = undefined;
    const requests = await Promise.all([lab.use(screenshot), lab.use(screenshot)]);
    expect(requests[0]).toEqual(frame);
    expect(firstVm.ended.aborted).toBe(true);
    expect(lab.starts).toHaveLength(2);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a screen waiting for its old VM does not start if Autopiloto stops being available", async () => {
  const lab = await harness();
  const shutdown = Promise.withResolvers<void>();
  try {
    await lab.use(screenshot);
    lab.vm().beforeStop = shutdown.promise;
    const releasing = lab.use({ type: "release" });
    const reopening = lab.use(screenshot).catch((failure: unknown) => String(failure));
    lab.preferences.set(autopilotEnabledKey, "0");
    shutdown.resolve();
    await releasing;
    expect(await reopening).toContain("Autopiloto");
    expect(lab.starts).toHaveLength(1);
  } finally {
    shutdown.resolve();
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

const askForCode = { type: "askPerson", purpose: "Digite o código que chegou no seu celular" } as const;

test("the agent asks the person to act: they take control, return it and the agent sees the new screen", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const waiting = lab.use(askForCode);
    await until(() => lab.permissions.length === 1);
    expect(lab.permissions[0]).toMatchObject({ kind: "handover", detail: askForCode.purpose });
    expect(lab.screen()).toMatchObject({ phase: "asking", waitsFor: "handover", controlledBy: "agent" });
    lab.controller.answer(lab.permissions[0]!.id, true);
    await until(() => lab.screen()?.controlledBy === "person");
    expect(lab.screen()).toMatchObject({ handoverRequest: askForCode.purpose, stopsAt: expect.any(Number) });
    await lab.controller.input(lab.screen()!.id, { type: "text", text: "123456" });
    lab.controller.set(lab.screen()!.id, "returnControl");
    expect(await waiting).toMatchObject({ jpeg: frame.jpeg, note: expect.stringContaining("returned control") });
    expect(lab.screen()?.handoverRequest).toBeUndefined();
    await lab.use(harmlessClick);
    expect(lab.vm().requests.filter((request) => request.command === "click")).toHaveLength(1);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("taking control directly accepts the request, declining tells the agent and the turn end releases the wait", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const direct = lab.use(askForCode);
    await until(() => lab.permissions.length === 1);
    lab.controller.set(lab.screen()!.id, "takeControl");
    expect(lab.permissions).toHaveLength(0);
    await until(() => lab.screen()?.handoverRequest === askForCode.purpose);
    lab.controller.set(lab.screen()!.id, "returnControl");
    expect(await direct).toMatchObject({ note: expect.stringContaining("returned control") });
    const declined = lab.use(askForCode);
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, false);
    expect(await declined).toMatchObject({ note: expect.stringContaining("did not take control") });
    const abandoned = lab.use(askForCode).catch((failure: unknown) => String(failure));
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, true);
    await until(() => lab.screen()?.controlledBy === "person");
    lab.finishTurn();
    expect(await abandoned).toContain("person is controlling");
    expect(lab.screen()).toMatchObject({ controlledBy: "person", stopsAt: expect.any(Number) });
    await lab.clock.advance(300_000);
    await until(() => !lab.screen());
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("taking control or stopping the screen closes the password card of that screen", async () => {
  const lab = await harness();
  const cancellations: AbortSignal[] = [];
  const askForSecret = async () => {
    const { screenId, cancelled } = await lab.session.prepareSecret(lab.main.id, { origin: "https://example.test", selector: "#password", submits: true });
    cancellations.push(cancelled);
    const privateUse = { kind: "autopilot" as const, destination: "", operation: "", screenId, hasSessionSecret: false };
    return lab.core.requestPermission(lab.main.id, { id: "secret", kind: "secret", title: "", detail: "", privateUse });
  };
  try {
    await lab.use(screenshot);
    for (const action of ["takeControl", "stop"] as const) {
      const answer = askForSecret();
      await until(() => lab.permissions.length === 1);
      expect(lab.screen()?.waitsFor).toBe("secret");
      await lab.controller.set(lab.screen()!.id, action);
      expect(await answer).toEqual({ allow: false });
      expect(cancellations.pop()?.aborted).toBe(true);
      if (action === "takeControl") lab.controller.set(lab.screen()!.id, "returnControl");
    }
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("only an outdated installation is replaced when CodeBun opens", async () => {
  const machines = fakeVirtualMachines();
  machines.state.isReady = false;
  const controller = createAutopilotController(machines.vms);
  expect(await controller.prepare()).toEqual({ status: "needsInstall" });
  expect(machines.installs).toEqual([]);
  machines.state.outdated = { allowsSharedKernel: true };
  expect(await controller.prepare()).toEqual({ status: "ready" });
  expect(machines.installs).toEqual([{ allowsSharedKernel: true }]);
  expect(await controller.prepare()).toEqual({ status: "ready" });
  expect(machines.installs).toHaveLength(1);
  await controller.dispose();
});

test("memory refusal reports limits and checks low memory only while the VM is on", async () => {
  const lab = await harness();
  try {
    lab.state.findRefusal = () => ({ reason: "memory", availableMiB: 850, neededMiB: 2048 });
    await expect(lab.use(screenshot)).rejects.toThrow(/2048 MiB.*850 MiB.*Continue/);
    await until(() => !lab.screen());
    expect(lab.starts).toHaveLength(0);
    await lab.clock.advance(30_000);
    expect(lab.state.memoryChecks).toBe(0);
    lab.state.findRefusal = () => undefined;
    await lab.use(screenshot);
    lab.state.isMemoryLow = true;
    await lab.clock.advance(15_000);
    expect(lab.vm().stops).toBe(0);
    lab.finishTurn();
    await lab.clock.advance(15_000);
    await until(() => lab.vm().stops === 1);
    const count = lab.state.memoryChecks;
    await lab.clock.advance(30_000);
    expect(lab.state.memoryChecks).toBe(count);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("idle deadline refreshes after use and expires on the fake clock", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    lab.finishTurn();
    expect(lab.screen()).toMatchObject({ phase: "idle", stopsAt: 301_000 });
    await lab.clock.advance(120_000);
    lab.startTurn();
    await lab.use(screenshot);
    lab.finishTurn();
    expect(lab.screen()?.stopsAt).toBe(421_000);
    await lab.clock.advance(299_999);
    expect(lab.vm().stops).toBe(0);
    await lab.clock.advance(1);
    await until(() => lab.vm().stops === 1);
    expect(lab.screen()).toBeUndefined();
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("only public browser actions ask and approvals are scoped to the page origin", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const vm = lab.vm();
    await lab.use(deleteClick);
    await lab.use({ type: "open", url: "http://localhost:8080", purpose: "Abrir site local" });
    await lab.use(deleteClick);
    vm.page = { visibleOrigins: ["http://127.0.0.9"], embeddedOrigins: [] };
    await lab.use(deleteClick);
    vm.page = { visibleOrigins: ["https://example.test"], embeddedOrigins: [] };
    await lab.use(harmlessClick);
    expect(lab.permissions).toHaveLength(0);
    const confirmClick = { ...deleteClick, target: "Confirm", context: "Records" };
    const first = lab.use({ ...deleteClick, context: "Records", next: [{ type: "click", target: "Confirm" }] });
    await until(() => lab.permissions.length === 1);
    expect(lab.screen()?.phase).toBe("asking");
    expect(lab.permissions[0]!.operation?.scope).toBe("https://example.test");
    expect(lab.permissions[0]!.detail?.split("\n").length).toBeGreaterThan(3);
    lab.controller.answer(lab.permissions[0]!.id, true);
    expect(await first).toMatchObject({ note: expect.stringContaining("approved") });
    await lab.use(confirmClick);
    vm.page.visibleOrigins = ["https://other.example.test"];
    const second = lab.use(confirmClick);
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, false);
    await expect(second).rejects.toThrow("refused");
    await expect(lab.use(confirmClick)).rejects.toThrow("refused");
    expect(lab.permissions).toHaveLength(0);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a critical step asks while any public page is visible, whichever window has the focus", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const vm = lab.vm();
    for (const [visibleOrigins, scope] of [
      [["http://localhost:3000", "https://example.test"], "https://example.test"],
      [["https://b.test", "https://a.test", "https://a.test"], "https://a.test, https://b.test"],
      [["http://localhost:3000", "null"], "null"],
    ] as const) {
      vm.page = { visibleOrigins: [...visibleOrigins], embeddedOrigins: [] };
      const asked = lab.use(deleteClick);
      await until(() => lab.permissions.length === 1);
      expect(lab.permissions[0]!.operation?.scope).toBe(scope);
      vm.page = { visibleOrigins: ["https://changed.test"], embeddedOrigins: [] };
      lab.controller.answer(lab.permissions[0]!.id, true);
      await expect(asked).rejects.toThrow("website changed");
    }
    vm.page = { visibleOrigins: ["http://localhost:3000"], embeddedOrigins: ["http://localhost:3000", "https://pay.test"] };
    const embedded = lab.use(deleteClick);
    await until(() => lab.permissions.length === 1);
    expect(lab.permissions[0]!.operation?.scope).toBe("https://pay.test");
    lab.finishTurn();
    await expect(embedded).rejects.toThrow("turn has ended");
    lab.startTurn();
    vm.page = { visibleOrigins: ["http://localhost:3000", "http://127.0.0.1:4000"], embeddedOrigins: ["http://localhost:3000"] };
    await lab.use(screenshot);
    await lab.use(deleteClick);
    expect(lab.permissions).toHaveLength(0);
    expect(vm.requests.filter((request) => request.command === "click")).toHaveLength(1);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("installing again while the removal still waits for the screen ends installed", async () => {
  const lab = await harness();
  const stop = Promise.withResolvers<void>();
  try {
    await lab.use(screenshot);
    lab.vm().beforeStop = stop.promise;
    lab.vms.uninstall = async () => {
      lab.state.isReady = false;
      return { status: "needsInstall" };
    };
    const removal = lab.controller.uninstall();
    const installation = lab.controller.install();
    await until(() => lab.vm().stops === 1);
    expect(lab.installs).toHaveLength(0);
    stop.resolve();
    expect((await removal).status).toBe("needsInstall");
    expect((await installation).status).toBe("ready");
    expect(lab.state.isReady).toBe(true);
  } finally {
    stop.resolve();
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a pause ends with the turn and a forgotten person control turns the screen off", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    lab.controller.set(lab.screen()!.id, "pause");
    expect(lab.screen()?.stopsAt).toBeUndefined();
    lab.finishTurn();
    expect(lab.screen()).toMatchObject({ phase: "idle", stopsAt: expect.any(Number) });
    lab.controller.set(lab.screen()!.id, "pause");
    expect(lab.screen()?.phase).toBe("idle");
    lab.startTurn();
    await lab.use(screenshot);
    lab.controller.set(lab.screen()!.id, "takeControl");
    await lab.clock.advance(200_000);
    await expect(lab.use(screenshot)).rejects.toThrow("person is controlling");
    expect(lab.screen()?.stopsAt).toBe(lab.clock.now() + 100_000);
    lab.finishTurn();
    await lab.controller.input(lab.screen()!.id, { type: "key", keys: "Escape" });
    await lab.clock.advance(200_000);
    expect(lab.vm().stops).toBe(0);
    await lab.clock.advance(100_000);
    await until(() => lab.vm().stops === 1);
    expect(lab.screen()).toBeUndefined();
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("a permission cancelled by the turn end or by taking control is not remembered as refused", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const vm = lab.vm();
    vm.page = { visibleOrigins: ["https://example.test"], embeddedOrigins: [] };
    const cancelledByTurn = lab.use(deleteClick).catch((failure: unknown) => failure);
    await until(() => lab.permissions.length === 1);
    lab.finishTurn();
    expect(String(await cancelledByTurn)).toContain("turn has ended");
    lab.startTurn();
    await lab.use(screenshot);
    const cancelledByTakeover = lab.use(deleteClick).catch((failure: unknown) => failure);
    await until(() => lab.permissions.length === 1);
    lab.controller.set(lab.screen()!.id, "takeControl");
    expect(String(await cancelledByTakeover)).toContain("person is controlling");
    lab.controller.set(lab.screen()!.id, "returnControl");
    await lab.use(screenshot);
    const asked = lab.use(deleteClick);
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, true);
    await asked;
    expect(vm.requests.filter((request) => request.command === "click")).toHaveLength(1);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("secret-like typing is refused on local and external pages and in Linux apps", async () => {
  const lab = await harness();
  const input = { type: "text", target: "Notes", purpose: "Preencher campo", critical: false, text: "4111111111111111" } as const;
  try {
    await lab.use(screenshot);
    const vm = lab.vm();
    for (const page of [{ visibleOrigins: [], embeddedOrigins: [] }, { visibleOrigins: ["http://localhost"], embeddedOrigins: [] }, { visibleOrigins: ["https://example.test"], embeddedOrigins: [] }]) {
      vm.page = page;
      await expect(lab.use(input)).rejects.toThrow("use_secret");
    }
    await expect(lab.use({ ...input, target: "Password", text: "example" })).rejects.toThrow("use_secret");
    await lab.use({ ...input, text: "41111111" });
    await expect(lab.use({ ...input, text: "11111111" })).rejects.toThrow("use_secret");
    expect(vm.requests.filter((request) => request.command === "text")).toHaveLength(1);
    expect(lab.permissions).toHaveLength(0);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("takeover blocks commands and in-flight images, person inputs work, and returning requires looking", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const vm = lab.vm();
    const blockedScreenshot = Promise.withResolvers<void>();
    vm.beforeScreenshot = blockedScreenshot.promise;
    const reading = lab.use(screenshot);
    void reading.catch(() => undefined);
    await until(() => vm.requests.filter((request) => request.command === "screenshot").length === 2);
    lab.controller.set(lab.screen()!.id, "takeControl");
    expect(lab.screen()).toMatchObject({ phase: "paused", controlledBy: "person" });
    await lab.controller.input(lab.screen()!.id, { type: "key", keys: "Enter" });
    blockedScreenshot.resolve();
    await expect(reading).rejects.toThrow("person is controlling");
    await expect(lab.use(harmlessClick)).rejects.toThrow("person is controlling");
    lab.controller.set(lab.screen()!.id, "returnControl");
    const returned = await lab.use(harmlessClick);
    expect(returned).toMatchObject({ jpeg: frame.jpeg, note: expect.stringContaining("back with you") });
    expect(vm.requests.filter((request) => request.command === "click")).toHaveLength(0);
    expect(lab.clock.settles).toBe(0);
    await lab.use(harmlessClick);
    expect(lab.clock.settles).toBe(1);
    expect(vm.requests.filter((request) => request.command === "click")).toHaveLength(1);
    expect(vm.requests.filter((request) => request.command === "key")).toHaveLength(1);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("preparing and filling a secret keeps agent screenshots blocked through disposal", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    const field = { origin: "https://example.test", selector: "#password", submits: true };
    await expect(lab.session.prepareSecret("another-actor", field)).rejects.toThrow();
    await expect(lab.session.prepareSecret(lab.main.id, { ...field, submits: false })).rejects.toThrow("submits=true");
    const prepared = await lab.session.prepareSecret(lab.main.id, field);
    expect(lab.vm().inspections).toEqual([{ origin: field.origin, selector: field.selector }]);
    expect(lab.screen()).toMatchObject({ phase: "asking", activity: "secret" });
    await expect(lab.use(screenshot)).rejects.toThrow("private sign-in");
    const filling = Promise.withResolvers<void>();
    lab.vm().beforeFill = filling.promise;
    const shownWaits: unknown[] = [];
    lab.core.on("change", () => shownWaits.push(lab.screen()?.waitsFor));
    const executed = prepared.execute("synthetic-value");
    expect(shownWaits).toEqual([undefined]);
    const disposed = prepared.dispose();
    await expect(lab.use(screenshot)).rejects.toThrow("private sign-in");
    filling.resolve();
    expect(await executed).toEqual({ filled: true });
    await disposed;
    expect(lab.vm().fills).toEqual([{ ...field, secret: "synthetic-value" }]);
    expect(await lab.use(screenshot)).toMatchObject({ jpeg: frame.jpeg, note: expect.stringContaining("finished using the secret") });
    expect(await lab.use(screenshot)).not.toHaveProperty("note");
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test.each(["starting", "active", "paused", "asking", "idle"] as const)("stop during %s closes the VM and refuses the same turn", async (phase) => {
  const lab = await harness();
  const boot = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  try {
    if (phase === "starting") {
      lab.state.beforeStart = boot.promise;
      pending = lab.use(screenshot);
      await until(() => lab.starts.length === 1);
    } else {
      await lab.use(screenshot);
      if (phase === "paused") {
        lab.controller.set(lab.screen()!.id, "pause");
        pending = lab.use(harmlessClick);
      }
      if (phase === "asking") {
        lab.vm().page = { visibleOrigins: ["https://example.test"], embeddedOrigins: [] };
        pending = lab.use(deleteClick);
        await until(() => lab.permissions.length === 1);
      }
      if (phase === "idle") lab.finishTurn();
    }
    expect(lab.screen()?.phase).toBe(phase);
    const pendingFailure = pending?.catch((failure: unknown) => failure);
    const stopping = lab.controller.set(lab.screen()!.id, "stop");
    boot.resolve();
    await stopping;
    if (pendingFailure) expect(await pendingFailure).toEqual(new Error("The person stopped Autopiloto. Continue this turn without the screen."));
    expect(lab.screen()).toBeUndefined();
    expect(lab.permissions).toHaveLength(0);
    expect(lab.vm().stops).toBe(1);
    if (phase !== "idle") await expect(lab.use(screenshot)).rejects.toThrow("person stopped");
    lab.finishTurn();
    lab.startTurn();
    expect(await lab.use(screenshot)).toEqual(frame);
  } finally {
    boot.resolve();
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("pause waits for resume and returns a fresh screenshot before acting", async () => {
  const lab = await harness();
  try {
    await lab.use(screenshot);
    lab.controller.set(lab.screen()!.id, "pause");
    const step = lab.use(harmlessClick);
    await Promise.resolve();
    expect(lab.vm().requests.filter((request) => request.command === "click")).toHaveLength(0);
    lab.controller.set(lab.screen()!.id, "resume");
    expect(await step).toMatchObject({ jpeg: frame.jpeg, note: expect.stringContaining("back with you") });
    expect(lab.vm().requests.filter((request) => request.command === "click")).toHaveLength(0);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("frames wait one second, omit an unchanged JPEG and release their watch lease", async () => {
  const lab = await harness();
  try {
    expect(await lab.controller.frame("missing")).toEqual({ state: "closed" });
    await lab.use(screenshot);
    const first = lab.controller.frame(lab.screen()!.id);
    expect(lab.vm().watches).toBe(1);
    lab.vm().showFrame?.(frame);
    const live = await first;
    expect(live).toMatchObject({ state: "live", ...frame });
    if (live.state !== "live") throw new Error("Expected a live frame");
    const unchanged = lab.controller.frame(lab.screen()!.id, live.sequence);
    await lab.clock.advance(1_000);
    expect(await unchanged).toEqual({ state: "live", sequence: live.sequence, width: frame.width, height: frame.height });
    const next = lab.controller.frame(lab.screen()!.id, live.sequence);
    lab.vm().showFrame?.({ ...frame, jpeg: "bmV4dA==" });
    expect(await next).toMatchObject({ state: "live", jpeg: "bmV4dA==" });
    await lab.clock.advance(2_999);
    expect(lab.vm().unwatches).toBe(0);
    await lab.clock.advance(1);
    expect(lab.vm().unwatches).toBe(1);
    const pending = lab.controller.frame(lab.screen()!.id, live.sequence);
    await lab.session.dispose();
    expect(await pending).toEqual({ state: "closed" });
    expect(lab.vm().unwatches).toBe(2);
  } finally {
    await lab.session.dispose();
    await lab.controller.dispose();
  }
});

test("copyProject omits protected and ignored files and saveFile exports without overwriting", async () => {
  const project = await fixture();
  const lab = await harness(project.repo);
  const side = lab.controller.attach(lab.core, join(project.directory, "state"));
  try {
    await Bun.write(join(project.repo, ".gitignore"), "ignored.txt\n");
    await Bun.write(join(project.repo, "ignored.txt"), "ignored");
    await Bun.write(join(project.repo, ".env"), "protected");
    await Bun.write(join(project.repo, "large.env"), "x".repeat(17 * 1024 * 1024));
    const credentialFiles = [".envrc", ".git-credentials", ".pypirc", "config/production.env"];
    for (const path of credentialFiles) await Bun.write(join(project.repo, path), "protected");
    await git(project.repo, ["add", "--force", ".env", "large.env"]);
    await side.perform(lab.main.id, screenshot);
    const copied = await side.perform(lab.main.id, { type: "copyProject", purpose: "Copiar arquivo do projeto" });
    expect(copied).toMatchObject({ directory: "/project", omitted: [".env", ...credentialFiles, "large.env", "ignored.txt"].sort() });
    expect(Object.keys(lab.vm().imports[0]!)).not.toContain(".env");
    expect(Object.keys(lab.vm().imports[0]!)).not.toContain("ignored.txt");
    const command = { type: "saveFile", purpose: "Exportar arquivo", path: "/tmp/../some:report.txt" } as const;
    const first = await side.perform(lab.main.id, command);
    const second = await side.perform(lab.main.id, command);
    expect(first).toEqual({ savedAs: join(project.directory, "state/autopilot/session-one/some_report.txt") });
    expect(second).toEqual({ savedAs: join(project.directory, "state/autopilot/session-one/some_report-1.txt") });
    if ("savedAs" in first) expect(await Bun.file(first.savedAs).text()).toBe(command.path);
  } finally {
    await side.dispose();
    await lab.session.dispose();
    await lab.controller.dispose();
    await project.cleanup();
  }
});

async function enableAutomaticPermissions(lab: Awaited<ReturnType<typeof harness>>, mode: "on" | "bypass" = "on") {
  await lab.use(screenshot);
  lab.vm().page.visibleOrigins = ["https://dev.example.test"];
  const initial = lab.use({ ...harmlessClick, critical: true });
  await until(() => lab.permissions.length === 1);
  lab.controller.answer(lab.permissions[0]!.id, true, mode);
  await initial;
  expect(lab.screen()?.automaticPermissions).toBe(mode);
  lab.adapters.codex.hold = true;
}

test("Autopiloto bypass covers one screen across turns without AI or cached sequence grants", async () => {
  const lab = await harness();
  try {
    await enableAutomaticPermissions(lab, "bypass");
    const machine = lab.vm();
    await lab.use(screenshot, lab.main.id, "another");
    expect(lab.screen("another")?.automaticPermissions).toBeUndefined();
    lab.finishTurn();
    lab.startTurn();
    await lab.use(screenshot);
    await lab.use({ ...harmlessClick, critical: true });
    await lab.use({ ...deleteClick, context: "Records", next: [{ type: "click", target: "Confirm" }] });
    expect(machine.requests.at(-2)).toMatchObject({ command: "click", mustStayUnchanged: "screen" });
    await lab.use({ type: "key", keys: "Delete", purpose: "Excluir registro", critical: true });
    await expect(lab.use({ type: "text", target: "Password", text: "example", purpose: "Preencher", critical: true })).rejects.toThrow("use_secret");
    expect(lab.permissions).toHaveLength(0);
    expect(lab.adapters.codex.sessions).toHaveLength(0);
    const request = lab.use(askForCode);
    await until(() => lab.screen()?.waitsFor === "handover");
    lab.controller.answer(lab.permissions[0]!.id, false);
    await request;
    lab.controller.set(lab.screen()!.id, "manual");
    const next = lab.use({ ...deleteClick, target: "Confirm", context: "Records" });
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, true, "bypass");
    await next;
    expect(lab.screen()?.automaticPermissions).toBe("bypass");
    await lab.use({ type: "release" });
    await lab.use(screenshot);
    expect(lab.screen()?.automaticPermissions).toBeUndefined();
  } finally {
    await lab.controller.dispose();
  }
});

test("revoking bypass while Autopiloto rechecks the destination cancels the pending input", async () => {
  const lab = await harness();
  try {
    await enableAutomaticPermissions(lab, "bypass");
    const machine = lab.vm();
    const screenId = lab.screen()!.id;
    let hasReadDestination = false;
    machine.readPage = async () => {
      if (hasReadDestination) lab.controller.set(screenId, "manual");
      hasReadDestination = true;
      return machine.page;
    };
    await lab.use(deleteClick);
    expect(lab.screen()?.automaticPermissions).toBeUndefined();
    expect(machine.requests.filter((request) => request.command === "click")).toHaveLength(1);
    expect(lab.adapters.codex.sessions).toHaveLength(0);
  } finally {
    await lab.controller.dispose();
  }
});

test("Autopiloto evaluates clicks only on the chosen screen and rechecks the site after the decision", async () => {
  const lab = await harness();
  try {
    await enableAutomaticPermissions(lab);
    const machine = lab.vm();
    const action = { ...harmlessClick, target: "Cadastrar", critical: true };
    await lab.use(screenshot, lab.main.id, "another");
    expect(lab.screen("another")?.automaticPermissions).toBeUndefined();
    lab.finishTurn();
    lab.startTurn();
    await lab.use(screenshot);
    const allowed = lab.use(action);
    const { sessions } = lab.adapters.codex;
    await until(() => !!sessions[0]?.wait);
    expect(JSON.parse(sessions[0]!.prompts[0]!).click.destination).toBe("https://dev.example.test");
    sessions[0]!.wait!.resolve({ status: "completed", text: "ALLOW" });
    await allowed;
    expect(machine.requests.at(-2)).toMatchObject({ command: "click", mustStayUnchanged: "screen" });
    const changed = lab.use(action);
    await until(() => !!sessions[1]?.wait);
    machine.page.visibleOrigins = ["https://elsewhere.example.test"];
    sessions[1]!.wait!.resolve({ status: "completed", text: "ALLOW" });
    await expect(changed).rejects.toThrow("website changed");
    expect(machine.requests.filter((request) => request.command === "click")).toHaveLength(2);
    await lab.use({ type: "release" });
    await lab.use(screenshot);
    expect(lab.screen()?.automaticPermissions).toBeUndefined();
  } finally {
    await lab.controller.dispose();
  }
});

test("automatic mode keeps high-risk actions, sequences and failed assessments manual", async () => {
  const lab = await harness();
  try {
    await enableAutomaticPermissions(lab);
    const deletion = lab.use(deleteClick);
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, false);
    await expect(deletion).rejects.toThrow("refused");
    await expect(lab.use(deleteClick)).rejects.toThrow("refused");
    const sequence = lab.use({ ...harmlessClick, critical: true, context: "Form", next: [{ type: "click", target: "Next" }] });
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, true);
    await sequence;
    expect(lab.adapters.codex.sessions).toHaveLength(0);
    lab.adapters.codex.failOpen = true;
    const failed = lab.use({ ...harmlessClick, critical: true, target: "Outro" });
    await until(() => lab.permissions.length === 1);
    lab.controller.answer(lab.permissions[0]!.id, false);
    await expect(failed).rejects.toThrow("refused");
    lab.controller.set(lab.screen()!.id, "manual");
    expect(lab.screen()?.automaticPermissions).toBeUndefined();
  } finally {
    await lab.controller.dispose();
  }
});

test("taking over Autopiloto cancels a pending AI decision without delivering the click", async () => {
  const lab = await harness();
  try {
    await enableAutomaticPermissions(lab);
    const pending = lab.use({ ...harmlessClick, target: "Salvar", critical: true });
    await until(() => lab.screen()?.automaticPermissions === "evaluating" && !!lab.adapters.codex.sessions[0]?.wait);
    lab.controller.set(lab.screen()!.id, "takeControl");
    await expect(pending).rejects.toThrow("person is controlling");
    expect(lab.permissions).toHaveLength(0);
    expect(lab.vm().requests.filter((request) => request.command === "click")).toHaveLength(1);
    expect(lab.screen()?.controlledBy).toBe("person");
  } finally {
    await lab.controller.dispose();
  }
});
