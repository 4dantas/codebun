import { expect, spyOn, test } from "bun:test";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import { runControlOperation } from "../../src/adapters/mcp/control-operations";
import { t } from "../../src/i18n/core";
import { computerControlEnabledKey, computerControlModeKey, computerControlSharingKey } from "../../src/domain/computer-control/settings";
import { agentNotes, agentRefusals } from "../src/host/computer-control/agent-notes";
import type { ComputerHelperError, ComputerHelperRequest } from "../src/contracts/computer-control";
import { remoteCommands } from "../src/contracts/remote";
import { Host } from "../src/host/host";
import { ComputerController } from "../src/host/computer-control/controller";
import { authorityCommands, ignoreAgentInput } from "../src/host/computer-control/command-guard";
import { readPermissionMode } from "../src/host/computer-control/automatic-permissions";
import { ComputerHelperFailure, ComputerHelperReplies, type ComputerHelperEvent } from "../src/host/computer-control/helper-process";

const look = { type: "screenshot", purpose: "Ver a tela" };
const save = { type: "click", x: 10, y: 20, target: "Salvar", purpose: "Guardar o arquivo", critical: false } as const;
const erase = { ...save, target: "Excluir conta", purpose: "Excluir a conta de teste" };

function fakeDesktop() {
  const panel = { isVisible: true };
  const timing = { renderTimeoutMs: 2_000, visibleMs: 1, idleBeforeReturnMs: 5_000, guideWaitMs: 40, gapNoticeMs: 20 };
  const primary = { name: "LG (HDMI-1)", isPrimary: true, x: 1920, y: 1080, width: 1280, height: 800, monitor: { x: 1920, y: 0, width: 2560, height: 1600, scale: 1 } };
  const screens = [primary];
  const requests: ComputerHelperRequest[] = [];
  const failures: Partial<Record<ComputerHelperRequest["command"], ComputerHelperError | ComputerHelperError[]>> = {};
  const beforeReply: Partial<Record<ComputerHelperRequest["command"], () => unknown>> = {};
  let onEvent: (event: ComputerHelperEvent) => void = () => {};
  let kills = 0;
  const controller = new ComputerController(
    (listener) => {
      onEvent = listener;
      return {
        async request(request) {
          requests.push(request);
          const planned = failures[request.command];
          const failure = Array.isArray(planned) ? planned.shift() : planned;
          if (!Array.isArray(planned) || !planned.length) delete failures[request.command];
          await beforeReply[request.command]?.();
          delete beforeReply[request.command];
          if (failure) throw new ComputerHelperFailure(failure);
          if (request.command === "start") return { screens };
          if (request.command === "screenshot")
            return { jpeg: "c2NyZWVu", width: 1280, height: 800 };
          return null;
        },
        kill: () => void kills++,
      };
    },
    () => true,
    timing,
  );
  const attach = (core: Host["core"]) => {
    const control = controller.attach(core);
    core.on("change", () => {
      const notice = control.state()?.noticeId;
      if (panel.isVisible && notice) controller.noticeShown(notice);
    });
    return control;
  };
  const commands = () => requests.map((request) => request.command);
  return { controller, attach, panel, timing, screens, requests, commands, failures, beforeReply, emit: (event: ComputerHelperEvent) => onEvent(event), kills: () => kills };
}

async function openSession(mode: "ask" | "auto", enableExtension = true, sharesDesktop = false) {
  const harness = await fixture();
  const native = fakeAdapters();
  native.claude.hold = true;
  const host = new Host({
    version: "test",
    invocation: { command: process.execPath, args: [resolve(import.meta.dir, "../../src/cli.ts")] },
    workspace: harness.repo,
    native,
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    emit() {},
  });
  await host.start();
  host.handlers.pluginConnect({ id: "claude" });
  const { core } = host;
  await until(() => core.main.engine === "claude" && !core.switching);
  core.store.setPreference(computerControlModeKey, mode);
  core.store.setPreference(computerControlSharingKey, sharesDesktop ? "1" : "0");
  if (enableExtension) host.handlers.featureEnable({ id: "computer-control", enabled: true });
  const desktop = fakeDesktop();
  core.computerControl?.dispose();
  core.computerControl = desktop.attach(core);
  const startTurn = async (text = "Use o computador") => {
    const promptsBefore = native.claude.sessions.flatMap((session) => session.prompts).length;
    host.handlers.submit({ text });
    await until(() => native.claude.sessions.flatMap((session) => session.prompts).length > promptsBefore);
  };
  await startTurn();
  const use = (action: object) => runControlOperation(core, core.main.id, "control_computer", action) as Promise<{ jpeg?: string; note?: string; screen?: number; screens?: { screen: number; name: string }[] }>;
  const decide = async (allow: boolean, always = false) => {
    await until(() => core.permissions.length > 0);
    const [permission] = core.permissions;
    desktop.controller.answer(permission!.id, allow, always);
    return permission!;
  };
  const endTurn = async () => {
    native.claude.sessions.at(-1)!.wait!.resolve({ status: "completed", text: "ok" });
    await until(() => !core.main.busy);
  };
  const shutdown = async () => {
    for (const session of native.claude.sessions) session.wait?.resolve({ status: "cancelled", text: "" });
    await host.shutdown();
    await harness.cleanup();
  };
  return { host, core, native, desktop, use, decide, startTurn, endTurn, shutdown };
}

type OpenSession = Awaited<ReturnType<typeof openSession>>;

function sessionTest(name: string, mode: "ask" | "auto", check: (session: OpenSession) => Promise<void>, sharesDesktop = false) {
  test(name, async () => {
    const session = await openSession(mode, true, sharesDesktop);
    try {
      await check(session);
    } finally {
      await session.shutdown();
    }
  }, 15_000);
}

test("Copiloto refreshes an open agent's tools on install and uninstall without granting screen access", async () => {
  const { core, native, desktop, host, startTurn, endTurn, shutdown } = await openSession("ask", false);
  const agent = () => native.claude.sessions.at(-1)!;
  const latest = () => agent().prompts.at(-1)!;
  try {
    const before = agent();
    expect(host.snapshot().canControlComputer).toBe(false);
    expect(before.options.bridge?.env.CODEBUN_CONTROL_COMPUTER).toBeUndefined();
    await endTurn();
    await host.handlers.extensionInstall({ id: "feature:computer-control" });
    expect(host.snapshot().canControlComputer).toBe(true);
    const request = "@Copiloto veja o aplicativo aberto";
    await startTurn(request);
    expect(agent()).not.toBe(before);
    expect(agent().options.bridge?.env.CODEBUN_CONTROL_COMPUTER).toBe("1");
    expect(latest()).toContain("CODEBUN COPILOTO");
    expect(latest()).toContain("control_computer");
    expect(latest().endsWith(request)).toBe(true);
    expect(core.store.messages(core.conversation.id, 1)[0]?.text).toBe(request);
    expect(desktop.commands()).toEqual([]);
    await endTurn();
    await host.handlers.extensionUninstall({ id: "feature:computer-control" });
    expect(host.snapshot().canControlComputer).toBe(false);
    await startTurn("@ Copiloto veja o aplicativo aberto");
    expect(agent().options.bridge?.env.CODEBUN_CONTROL_COMPUTER).toBeUndefined();
    expect(latest()).toContain("Copiloto is unavailable");
    expect(desktop.commands()).toEqual([]);
  } finally {
    await shutdown();
  }
}, 15_000);

sessionTest("Copiloto works during a turn and from the queue without leaking into later prompts", "ask", async ({ core, native, host, desktop }) => {
  const agent = native.claude.sessions.at(-1)!;
  expect(agent.prompts[0]).not.toContain("CODEBUN COPILOTO");
  const followUp = "@ Copiloto veja a tela";
  await core.steer(followUp);
  expect(agent.steered[0]).toContain("CODEBUN COPILOTO");
  expect(agent.steered[0]?.endsWith(followUp)).toBe(true);
  expect(core.store.messages(core.conversation.id, 1)[0]?.text).toBe(followUp);
  host.handlers.submit({ text: "@copiloto, abra o menu" });
  host.handlers.submit({ text: "Resuma", attachments: [{ id: "example", kind: "text", name: "example", text: "@Copiloto clique" }] });
  await until(() => core.queuedMessages.length === 2);
  agent.wait!.resolve({ status: "completed", text: "ok" });
  await until(() => agent.prompts.length === 2);
  expect(agent.prompts[1]).toContain("CODEBUN COPILOTO");
  agent.wait!.resolve({ status: "completed", text: "ok" });
  await until(() => agent.prompts.length === 3);
  expect(agent.prompts[2]).not.toContain("CODEBUN COPILOTO");
  expect(desktop.commands()).toEqual([]);
});

test("automatic mode alone never activates the extension or exposes computer control", async () => {
  const session = await openSession("auto", false);
  const { host, core, desktop, use } = session;
  try {
    expect(host.snapshot().features?.["computer-control"]).toBe(false);
    expect(core.computerControl?.canUse(core.main.id)).toBe(false);
    await expect(use(look)).rejects.toThrow();
    expect(desktop.commands()).toEqual([]);
    host.handlers.featureEnable({ id: "computer-control", enabled: true });
    expect((await use(look)).jpeg).toBeTruthy();
    host.handlers.featureEnable({ id: "computer-control", enabled: false });
    await expect(use(look)).rejects.toThrow();
    expect(core.computerControl?.canUse(core.main.id)).toBe(false);
  } finally {
    await session.shutdown();
  }
});

sessionTest("asking mode opens nothing before the person allows it, and a refusal lasts the whole turn", "ask", async ({ core, desktop, use, decide, startTurn, endTurn }) => {
  const refused = use(look);
  const permission = await decide(false);
  expect(permission.detail).toContain(look.purpose);
  expect(permission.detail).toContain(t("computer.askDetail", { purpose: look.purpose }));
  await expect(refused).rejects.toThrow("refused computer control");
  expect(desktop.requests).toEqual([]);
  await expect(use(look)).rejects.toThrow("Do not try again");
  expect(core.permissions).toEqual([]);
  await endTurn();
  await startTurn();
  const allowed = use(look);
  await decide(true);
  expect((await allowed).jpeg).toBe("c2NyZWVu");
  expect(desktop.commands()).toEqual(["start", "resume", "screenshot"]);
});

sessionTest("always allowing asks once, survives a new turn and still asks before a critical step", "ask", async ({ core, host, desktop, use, decide, startTurn, endTurn }) => {
  const initial = use(look);
  await decide(true, true);
  await initial;
  const firstAvatar = host.snapshot().computerControl?.avatarSeed;
  expect(firstAvatar).toBeTruthy();
  expect(desktop.requests[0]).toMatchObject({ command: "start", avatarSeed: firstAvatar });
  expect(core.store.preference(computerControlModeKey)).toBe("auto");
  await use({ type: "release" });
  await endTurn();
  await startTurn();
  desktop.panel.isVisible = false;
  const next = use(look);
  await until(() => !!host.snapshot().computerControl?.noticeId);
  const nextAvatar = host.snapshot().computerControl?.avatarSeed;
  expect(nextAvatar).toBeTruthy();
  expect(nextAvatar).not.toBe(firstAvatar);
  expect(core.permissions).toHaveLength(0);
  expect(desktop.commands()).toEqual(["start", "resume", "screenshot"]);
  desktop.controller.noticeShown(host.snapshot().computerControl!.noticeId!);
  expect((await next).jpeg).toBeTruthy();
  const deletion = use(erase);
  await until(() => !!host.snapshot().computerControl?.permission);
  expect(host.snapshot().computerControl?.avatarSeed).toBe(nextAvatar);
  expect((await decide(false)).title).toContain("Excluir conta");
  await expect(deletion).rejects.toThrow("refused this step");
  expect(desktop.commands()).not.toContain("click");
});

sessionTest("allowing once lasts one use, and approving a critical step never becomes a permanent permission", "ask", async ({ core, use, decide }) => {
  const first = use(look);
  await decide(true);
  await first;
  const step = use(erase);
  await decide(true, true);
  await step;
  expect(core.store.preference(computerControlModeKey)).toBe("ask");
  await use({ type: "release" });
  const second = use(look);
  expect((await decide(true)).title).toBe(t("computer.askTitle"));
  await second;
});

sessionTest("the panel must render the right notice before automatic access and Stop cancels it", "auto", async ({ host, desktop, use }) => {
  desktop.panel.isVisible = false;
  desktop.timing.visibleMs = 1_000;
  const opening = Promise.allSettled([use(look)]);
  await until(() => !!host.snapshot().computerControl?.noticeId);
  const notice = host.snapshot().computerControl!;
  expect(notice.purpose).toBe(look.purpose);
  expect(notice.permission).toBeUndefined();
  desktop.controller.noticeShown("stale");
  expect(desktop.commands()).toEqual([]);
  expect(notice.continuesAt).toBeUndefined();
  desktop.controller.noticeShown(notice.noticeId!);
  const startsIn = host.snapshot().computerControl!.continuesAt! - Date.now();
  expect(startsIn).toBeGreaterThan(900);
  expect(startsIn).toBeLessThanOrEqual(1_000);
  await desktop.controller.set("stop");
  expect((await opening)[0].status).toBe("rejected");
  expect(desktop.commands()).toEqual([]);
  await expect(use(look)).rejects.toThrow("Do not try again");
});

sessionTest("automatic access is rechecked after the notice", "auto", async ({ core, host, desktop, use }) => {
  desktop.panel.isVisible = false;
  const pending = Promise.allSettled([use(look)]);
  await until(() => !!host.snapshot().computerControl?.noticeId);
  core.store.setPreference(computerControlModeKey, "ask");
  desktop.controller.noticeShown(host.snapshot().computerControl!.noticeId!);
  expect((await pending)[0].status).toBe("rejected");
  expect(desktop.commands()).toEqual([]);
});

sessionTest("a missing panel aborts automatic access without touching the desktop", "auto", async ({ desktop, use }) => {
  desktop.panel.isVisible = false;
  desktop.timing.renderTimeoutMs = 25;
  await expect(use(look)).rejects.toThrow("start notice");
  expect(desktop.commands()).toEqual([]);
  desktop.panel.isVisible = true;
  desktop.timing.renderTimeoutMs = 1000;
  expect((await use(look)).jpeg).toBeTruthy();
});

sessionTest("ordinary steps run without asking and only a critical one waits for the person", "auto", async ({ core, desktop, use, decide }) => {
  expect((await use(save)).note).toContain("had not seen the screen");
  expect(desktop.commands()).not.toContain("click");
  await use(save);
  expect(desktop.requests.find((request) => request.command === "click")).toEqual({
    command: "click", x: 10, y: 20, button: "left", count: 1, mustStayUnchanged: "target",
  });
  expect(core.permissions).toEqual([]);

  const refused = use(erase);
  const permission = await decide(false);
  expect(permission.title).toContain("Excluir conta");
  expect(permission.detail).toContain(t("computer.reason.wording"));
  await expect(refused).rejects.toThrow("refused this step");
  await expect(use(erase)).rejects.toThrow("refused this step");
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);

  const allowed = use({ ...erase, target: "Excluir arquivo", count: 2 });
  expect((await decide(true)).title).toContain("×2");
  await allowed;
  expect(desktop.commands().slice(-3)).toEqual(["resume", "click", "screenshot"]);
  expect(desktop.requests.at(-2)).toMatchObject({ mustStayUnchanged: "screen" });
});

const publication = { context: "Editor · relatório", purpose: "Publicar o relatório", critical: true };
const publish = { ...save, ...publication, target: "Publicar" };
const confirm = { ...publish, target: "Confirmar", x: 140, y: 250 };
const share = { ...publish, target: "Compartilhar", x: 300, y: 90 };
const foreseen = [{ type: "click", target: confirm.target }, { type: "click", target: share.target }];
const publishSequence = { ...publish, next: foreseen };
const sequenceTitle = t("computer.sequenceTitle", { count: 3 });

sessionTest("one prompt covers every listed input and each runs later as its own step without asking", "ask", async ({ core, desktop, host, use, decide }) => {
  const opening = use(look);
  await decide(true);
  await opening;
  const first = use(publishSequence);
  await until(() => core.permissions.length === 1);
  const prompt = host.snapshot().computerControl?.permission!;
  expect(prompt.title).toBe(sequenceTitle);
  expect(prompt.detail).toContain(publication.context);
  expect(prompt.detail).toContain(publication.purpose);
  expect(prompt.detail.split("\n").slice(0, 3).map((line) => line.slice(3))).toEqual(
    [publish, confirm, share].map(({ target }) => t("computer.clickTitle", { target })),
  );
  expect(desktop.commands()).not.toContain("click");
  await decide(true, true);
  expect((await first).note).toBe(agentNotes.sequenceApproved);
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);
  expect(core.store.preference(computerControlModeKey)).toBe("ask");
  await use(save);
  await use({ ...share, x: 310 });
  expect((await use(confirm)).note).toBeUndefined();
  expect(core.permissions).toEqual([]);
  expect(desktop.requests.filter((request) => request.command === "click")).toMatchObject([
    { x: publish.x, mustStayUnchanged: "screen" },
    { x: save.x, mustStayUnchanged: "target" },
    { x: 310, mustStayUnchanged: "screen" },
    { x: confirm.x, mustStayUnchanged: "screen" },
  ]);
  const repeated = use(confirm);
  expect((await decide(false)).title).toContain(confirm.target);
  await expect(repeated).rejects.toThrow(agentRefusals.action);
});

sessionTest("refusing the sequence sends no input and refuses each one separately", "auto", async ({ desktop, use, decide }) => {
  await use(look);
  const first = use(publishSequence);
  expect((await decide(false)).title).toBe(sequenceTitle);
  await expect(first).rejects.toThrow(agentRefusals.sequence);
  for (const action of [publish, confirm, share, { ...publish, target: "Outro", next: foreseen }])
    await expect(use(action)).rejects.toThrow(agentRefusals.action);
  expect(desktop.commands()).not.toContain("click");
});

sessionTest("an input that was not listed or belongs to another context asks on its own", "auto", async ({ core, use, decide }) => {
  await use(look);
  for (const change of [{ context: "Editor · orçamento" }, { context: undefined }, { target: "Excluir rascunho" }]) {
    const first = use(publishSequence);
    expect((await decide(true)).title).toBe(sequenceTitle);
    await first;
    const modified = use({ ...confirm, ...change });
    expect((await decide(true)).title).toContain(change.target ?? confirm.target);
    await modified;
  }
  await use(confirm);
  await use(share);
  expect(core.permissions).toEqual([]);
});

sessionTest("an approved sequence does not follow the agent to another screen", "auto", async ({ desktop, use, decide }) => {
  desktop.screens.push({ ...desktop.screens[0]!, name: "Tela embutida (eDP-1)", isPrimary: false, x: 0 });
  await use(look);
  const first = use(publishSequence);
  await decide(true);
  await first;
  await use({ ...look, screen: 2 });
  const elsewhere = use(confirm);
  expect((await decide(false)).title).toContain(confirm.target);
  await expect(elsewhere).rejects.toThrow(agentRefusals.action);
});

sessionTest("an approved input that did not run stays approved for the retry and is spent once it runs", "auto", async ({ core, desktop, use, decide }) => {
  await use(look);
  desktop.failures.click = "screenChanged";
  const first = use(publishSequence);
  await decide(true);
  expect((await first).note).toContain("screen changed");
  expect((await use(publish)).note).toBeUndefined();
  await use(confirm);
  desktop.failures.click = "screenChanged";
  const single = use(erase);
  await decide(true);
  expect((await single).note).toContain("screen changed");
  await use(erase);
  expect(core.permissions).toEqual([]);
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(5);
  const spent = use(erase);
  await decide(false);
  await expect(spent).rejects.toThrow(agentRefusals.action);
});

sessionTest("the Pause button ends the approved sequence", "auto", async ({ host, desktop, use, decide }) => {
  await use(look);
  const first = use(publishSequence);
  await decide(true);
  await first;
  desktop.controller.set("pause");
  desktop.controller.set("resume");
  await until(() => host.snapshot().computerControl?.phase === "active");
  expect((await use(confirm)).note).toContain("control is back with you");
  const afterPause = use(confirm);
  expect((await decide(false)).title).toContain(confirm.target);
  await expect(afterPause).rejects.toThrow(agentRefusals.action);
});

sessionTest("only a critical first input asks, and it asks for what it lists", "auto", async ({ use, decide }) => {
  await use(look);
  const ordinary = { ...save, context: "Editor", purpose: "Revisar o texto" };
  const critical = { ...ordinary, target: "Excluir" };
  expect((await use({ ...ordinary, next: [{ type: "click", target: critical.target }] })).note).toBeUndefined();
  const listing = use({ ...critical, next: [{ type: "click", target: ordinary.target }] });
  expect((await decide(true)).title).toBe(t("computer.sequenceTitle", { count: 2 }));
  expect((await listing).note).toBe(agentNotes.sequenceApproved);
});

sessionTest("several screens are listed, can be looked at one by one and keep the steps on the latest one", "auto", async ({ desktop, use }) => {
  expect((await use(look)).screens).toBeUndefined();
  await use({ type: "release" });
  desktop.screens.push({ ...desktop.screens[0]!, name: "Tela embutida (eDP-1)", isPrimary: false, x: 0 });
  const first = await use(look);
  expect(first.screen).toBe(1);
  expect(first.screens?.map(({ screen, name }) => [screen, name])).toEqual([[1, "LG (HDMI-1)"], [2, "Tela embutida (eDP-1)"]]);
  expect((await use({ ...look, screen: 2 })).screen).toBe(2);
  expect((await use(save)).screen).toBe(2);
  expect(desktop.requests.at(-1)).toEqual({ command: "screenshot", screen: 1 });
  await expect(use({ ...look, screen: 3 })).rejects.toThrow("There is no screen 3");
  expect((await use(look)).screen).toBe(2);
});

sessionTest("a target that never stops changing does not lock the agent out", "auto", async ({ desktop, use }) => {
  await use(look);
  for (const expected of ["target", "target", "nothing", "target"]) {
    if (expected === "target" && desktop.commands().filter((command) => command === "click").length < 2)
      desktop.failures.click = "screenChanged";
    await use(save);
    expect(desktop.requests.findLast((request) => request.command === "click")).toMatchObject({ mustStayUnchanged: expected });
  }
});

sessionTest("nothing reaches the desktop while an approval is open", "auto", async ({ core, desktop, use, decide }) => {
  await use(look);
  const before = desktop.requests.length;
  const critical = use(erase);
  const next = use(save);
  await until(() => core.permissions.length > 0);
  await Bun.sleep(50);
  expect(desktop.commands().slice(before)).toEqual(["point"]);
  await decide(false);
  await expect(critical).rejects.toThrow();
  await next;
  expect(core.permissions).toEqual([]);
});

const ordinaryInputs = [
  save,
  { ...save, type: "drag", toX: 30, toY: 40 },
  { ...save, type: "scroll", deltaY: 80 },
  { type: "text", text: "Olá", purpose: "Preencher o nome", critical: false },
  { type: "key", keys: "Tab", purpose: "Avançar um campo", critical: false },
] as const;

for (const mode of ["ask", "auto"] as const) {
  sessionTest(`${mode} runs ordinary mouse and keyboard steps without a question`, mode, async ({ core, desktop, use, decide }) => {
    const opening = use(look);
    if (mode === "ask") await decide(true);
    await opening;
    await use({ type: "wait", seconds: 0 });
    for (const input of ordinaryInputs) {
      const before = desktop.requests.length;
      await use(input);
      expect(desktop.commands().slice(before)).toEqual([input.type, "screenshot"]);
      expect(core.permissions).toEqual([]);
      expect(core.computerControl!.state()?.activity).toBe(input.type);
    }
    expect(core.computerControl!.state()?.activityDetail).toBe("Tab");
    await use(save);
    expect(core.computerControl!.state()).toMatchObject({ activity: "click", activityDetail: "Salvar", purpose: save.purpose });
    await use({ type: "release" });
    expect(desktop.kills()).toBe(1);
  });
}

sessionTest("the agent keeps working, and can still start or ask, after the person switches to another conversation", "auto", async ({ core, host, desktop, use, decide }) => {
  await use(look);
  await host.handlers.sessionNew(undefined);
  expect(host.snapshot().computerControl?.phase).toBe("active");
  await use(save);
  expect(desktop.commands()).toContain("click");
  const critical = use(erase);
  await until(() => host.snapshot().computerControl?.phase === "asking");
  expect(host.snapshot().computerControl?.permission?.title).toContain("Excluir conta");
  await decide(true);
  await critical;
  await use({ type: "release" });
  expect(core.computerControl!.canUse(core.main.id)).toBe(true);
  expect((await use(look)).jpeg).toBeTruthy();
  await desktop.controller.set("stop");
  expect(host.snapshot().computerControl).toBeUndefined();
  await expect(use(look)).rejects.toThrow("stopped computer control");
});

sessionTest("going back to asking or turning the extension off stops an agent at once", "auto", async ({ core, host }) => {
  const { computerController } = await import("../src/host/computer-control/controller");
  core.computerControl!.dispose();
  core.computerControl = computerController.attach(core);
  const stop = spyOn(computerController, "set");
  try {
    await host.handlers.plugin({ id: "computer-control", name: "setMode", input: { mode: "auto" } });
    expect(stop).not.toHaveBeenCalled();
    await host.handlers.plugin({ id: "computer-control", name: "setMode", input: { mode: "ask" } });
    expect(stop).toHaveBeenLastCalledWith("stop");
    host.handlers.featureEnable({ id: "computer-control", enabled: false });
    expect(stop).toHaveBeenCalledTimes(2);
  } finally {
    stop.mockRestore();
  }
});

sessionTest("taking the mouse pauses the agent, discards the pending step and control returns by itself once the person stops", "auto", async ({ host, core, desktop, use }) => {
  await use(look);
  const quiet = Promise.withResolvers<void>();
  desktop.beforeReply.resume = () => quiet.promise;
  desktop.emit({ event: "takeover" });
  expect(host.snapshot().computerControl).toMatchObject({ phase: "paused", isHeld: false });
  expect(desktop.requests.at(-1)).toEqual({ command: "resume", afterIdleMs: desktop.timing.idleBeforeReturnMs });
  const before = desktop.requests.length;
  const step = use(save);
  desktop.emit({ event: "returning", remainingMs: 4_000 });
  const returnsIn = host.snapshot().computerControl!.continuesAt! - Date.now();
  expect(returnsIn).toBeGreaterThan(3_900);
  expect(returnsIn).toBeLessThanOrEqual(4_000);
  desktop.emit({ event: "busy" });
  expect(host.snapshot().computerControl?.continuesAt).toBeUndefined();
  await Bun.sleep(20);
  expect(desktop.requests).toHaveLength(before);
  expect(core.permissions).toEqual([]);
  quiet.resolve();
  expect((await step).note).toContain("control is back with you");
  expect(desktop.commands()).not.toContain("click");
  expect(host.snapshot().computerControl?.phase).toBe("active");

  desktop.failures.click = "takeover";
  expect((await use(save)).note).toContain("may be incomplete");
  expect(core.permissions).toEqual([]);
});

sessionTest("a screenshot under way when the person takes the mouse never reaches the agent", "auto", async ({ core, desktop, use }) => {
  await use(look);
  desktop.failures.screenshot = "takeover";
  expect((await use(look)).note).toContain("control is back with you");

  const requestsBefore = desktop.requests.length;
  desktop.beforeReply.screenshot = () => desktop.emit({ event: "takeover" });
  await use(look);
  expect(desktop.commands().slice(requestsBefore)).toEqual(["screenshot", "resume", "screenshot"]);
  expect(core.permissions).toEqual([]);
});

sessionTest("the Pause button holds the control until Resume, and the agent looks again", "auto", async ({ host, desktop, use }) => {
  await use(look);
  desktop.controller.set("pause");
  expect(desktop.commands().at(-1)).toBe("pause");
  expect(host.snapshot().computerControl).toMatchObject({ phase: "paused", isHeld: true });
  desktop.emit({ event: "returning", remainingMs: 4_000 });
  expect(host.snapshot().computerControl?.continuesAt).toBeUndefined();
  await Bun.sleep(20);
  expect(desktop.commands().at(-1)).toBe("pause");
  desktop.controller.set("resume");
  await until(() => host.snapshot().computerControl?.phase === "active");
  expect(desktop.requests.at(-1)).toEqual({ command: "resume", afterIdleMs: undefined });
  expect((await use(save)).note).toContain("control is back with you");
  expect(desktop.commands()).not.toContain("click");
});

sessionTest("keeping it paused cancels the automatic return", "auto", async ({ host, desktop, use }) => {
  await use(look);
  const cancelled = Promise.withResolvers<void>();
  desktop.failures.resume = "takeover";
  desktop.beforeReply.resume = () => cancelled.promise;
  desktop.emit({ event: "takeover" });
  desktop.emit({ event: "returning", remainingMs: 4_000 });
  desktop.controller.set("pause");
  expect(host.snapshot().computerControl).toMatchObject({ phase: "paused", isHeld: true });
  expect(host.snapshot().computerControl?.continuesAt).toBeUndefined();
  cancelled.resolve();
  await Bun.sleep(20);
  expect(desktop.commands().slice(-2)).toEqual(["resume", "pause"]);
  expect(host.snapshot().computerControl?.phase).toBe("paused");
  desktop.controller.set("resume");
  await until(() => host.snapshot().computerControl?.phase === "active");
});

sessionTest("pointing guides the person without sending input and waits for them to act", "auto", async ({ host, core, desktop, use }) => {
  await use(look);
  const guide = { type: "point", x: 30, y: 40, target: "Entrar", purpose: "Clique em Entrar e digite a sua senha" };
  desktop.timing.guideWaitMs = 2_000;
  const pointing = use(guide);
  await until(() => desktop.commands().at(-1) === "point");
  expect(desktop.requests.at(-1)).toEqual({ command: "point", x: 30, y: 40 });
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active", activity: "point", activityDetail: "Entrar", purpose: guide.purpose });
  desktop.emit({ event: "takeover" });
  expect((await pointing).note).toContain("after you pointed");
  desktop.timing.guideWaitMs = 20;
  expect((await use(guide)).note).toContain("has not used the mouse");
  expect(core.permissions).toEqual([]);
  expect(desktop.commands().filter((command) => !["start", "resume", "screenshot", "point"].includes(command))).toEqual([]);
  await expect(use({ ...guide, target: undefined })).rejects.toThrow();
  await use(look);
  desktop.failures.point = "invalidInput";
  await expect(use(guide)).rejects.toThrow();
  expect(host.snapshot().computerControl).toMatchObject({ activity: "screenshot", preview: undefined });
});

function sharedTest(name: string, check: (session: OpenSession) => Promise<void>) {
  sessionTest(name, "auto", check, true);
}

const field = { x: 300, y: 120 };
const askForPassword = { type: "point", x: 30, y: 40, target: "Senha", purpose: "Digite a sua senha" } as const;
const typeName = { type: "text", text: "Ana", target: "Nome", purpose: "Preencher o nome", critical: false, ...field } as const;

sharedTest("a listed text and shortcut keep their own field, idle and stability checks", async ({ use, desktop, decide }) => {
  await use(look);
  const scope = { ...publication, context: "Editor\nRelatório", purpose: "Publicar\nRelatório" };
  const typing = { ...typeName, ...scope };
  const shortcut = { ...scope, type: "key", keys: "ctrl+enter", target: "Nome", ...field };
  const first = use({ ...typing, next: [{ type: "key", keys: shortcut.keys, target: shortcut.target }] });
  const prompt = await decide(true);
  expect(prompt.operation?.command).toContain(typing.text);
  expect(prompt.detail).not.toContain(typing.text);
  expect(prompt.detail).toContain("Editor Relatório · Publicar Relatório");
  expect(prompt.detail).toContain(typing.target);
  expect(prompt.detail).toContain(shortcut.keys);
  await first;
  await expect(use({ ...shortcut, x: undefined })).rejects.toThrow(agentRefusals.missingField);
  await use(shortcut);
  expect(desktop.commands().slice(-6)).toEqual(["waitForGap", "text", "screenshot", "waitForGap", "key", "screenshot"]);
  expect(desktop.requests.at(-2)).toMatchObject({ command: "key", mustStayUnchanged: "screen", ...field });
});

sharedTest("sharing the computer, the person's own work does not end the approved sequence", async ({ core, use, desktop, decide }) => {
  await use(look);
  const first = use(publishSequence);
  await decide(true);
  await first;
  desktop.emit({ event: "takeover" });
  desktop.failures.click = "personActive";
  await use(confirm);
  await use(share);
  expect(core.permissions).toEqual([]);
});

sessionTest("a sequence evaluates combined typing and masks sensitive text in a listed step", "auto", async ({ use, decide }) => {
  await use(look);
  const first = { type: "text", text: "rm -", critical: true, context: "Terminal", purpose: "Limpar cache" };
  const second = { ...first, text: "rf build", critical: false };
  const combined = use({ ...first, next: [{ type: "text", text: second.text }] });
  const prompt = await decide(true);
  expect(prompt.title).toBe(t("computer.sequenceTitle", { count: 2 }));
  expect(prompt.detail).toContain(t("computer.reason.command"));
  await combined;
  await use(second);
  const card = { type: "text", text: "4111 1111 1111 1111" };
  const sensitive = use({ ...publish, next: [card] });
  const masked = await decide(false);
  expect(masked.detail).toContain(t("computer.reason.secret"));
  expect(JSON.stringify(masked)).not.toContain(card.text);
  expect(masked.operation?.command).toContain("41…11");
  await expect(sensitive).rejects.toThrow(agentRefusals.sequence);
});

sessionTest("a release never carries an approved sequence to the next session", "auto", async ({ use, decide }) => {
  await use(look);
  const sequence = use(publishSequence);
  await decide(true);
  await sequence;
  await use({ type: "release" });
  await use(look);
  const standalone = use(confirm);
  expect((await decide(false)).title).toContain(confirm.target);
  await expect(standalone).rejects.toThrow(agentRefusals.action);
});

sharedTest("sharing the computer, left clicks and scrolls wait for a pause and go as touches that never block the window", async ({ host, core, desktop, use }) => {
  await use(look);
  expect(desktop.requests[0]).toEqual({
    command: "start", agent: "Claude Code", avatarSeed: host.snapshot().computerControl?.avatarSeed, sharesDesktop: true,
  });
  expect(desktop.requests.find((request) => request.command === "resume")).toEqual({ command: "resume", afterIdleMs: undefined });
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active", sharesDesktop: true });
  desktop.beforeReply.click = () => expect(desktop.controller.mayEchoInput()).toBe(false);
  await use({ ...save, count: 2 });
  await use({ type: "scroll", x: 10, y: 20, target: "Lista", purpose: "Ver o fim da lista", critical: false, deltaY: 300 });
  expect(desktop.requests.filter((request) => request.command === "click" || request.command === "scroll")).toEqual([
    { command: "click", x: 10, y: 20, button: "left", count: 2, mustStayUnchanged: "target", touch: true },
    { command: "scroll", x: 10, y: 20, deltaX: 0, deltaY: 300, mustStayUnchanged: "nothing", touch: true },
  ]);
  expect(desktop.commands().slice(-6)).toEqual(["waitForGap", "click", "screenshot", "waitForGap", "scroll", "screenshot"]);
  expect(desktop.controller.mayEchoInput()).toBe(false);
  expect(core.permissions).toEqual([]);
});

sharedTest("sharing the computer, typing waits for the person to pause, goes to the given field and blocks the window only while it types", async ({ host, core, desktop, use }) => {
  await use(look);
  const gap = Promise.withResolvers<void>();
  desktop.beforeReply.waitForGap = () => gap.promise;
  desktop.beforeReply.text = () => expect(desktop.controller.mayEchoInput()).toBe(true);
  const typing = use(typeName);
  await until(() => host.snapshot().computerControl?.isWaitingForPerson === true);
  expect(desktop.controller.mayEchoInput()).toBe(false);
  expect(desktop.commands()).not.toContain("text");
  gap.resolve();
  await typing;
  expect(host.snapshot().computerControl?.isWaitingForPerson).toBeUndefined();
  expect(desktop.commands().slice(-3)).toEqual(["waitForGap", "text", "screenshot"]);
  expect(desktop.requests.at(-2)).toEqual({ command: "text", text: "Ana", ...field, mustStayUnchanged: "target", touch: true });

  const before = desktop.requests.length;
  const unplacedSteps = [
    { ...typeName, x: undefined, y: undefined },
    { ...typeName, target: undefined },
    { type: "key", keys: "ctrl+s", purpose: "Salvar", critical: true },
  ];
  for (const unplaced of unplacedSteps) await expect(use(unplaced)).rejects.toThrow(agentRefusals.missingField);
  expect(desktop.requests).toHaveLength(before);
  expect(core.permissions).toEqual([]);
});

sharedTest("sharing the computer, the touch that gives a field the keyboard is judged by the label of that field", async ({ desktop, use, decide }) => {
  await use(look);
  const step = use({ type: "key", keys: "Tab", target: "Excluir conta", purpose: "Avançar", critical: false, ...field });
  await decide(false);
  await expect(step).rejects.toThrow(agentRefusals.action);
  expect(desktop.commands()).not.toContain("key");
});

sessionTest("taking turns, text and keys go to the focused window and never click a field first", "auto", async ({ core, desktop, use }) => {
  await use(look);
  await use({ ...typeName, target: "Excluir conta" });
  await use({ type: "key", keys: "Tab", target: "Nome", purpose: "Avançar", critical: false, ...field });
  expect(desktop.requests.filter((request) => request.command === "text" || request.command === "key")).toEqual([
    { command: "text", text: "Ana", mustStayUnchanged: "target" },
    { command: "key", keys: "Tab", mustStayUnchanged: "target" },
  ]);
  expect(desktop.requests.find((request) => request.command === "text")).not.toHaveProperty("x");
  expect(core.permissions).toEqual([]);
});

sharedTest("sharing the computer, the person's mouse never pauses the agent and a step they cut short is reported", async ({ host, desktop, use }) => {
  await use(look);
  desktop.emit({ event: "takeover" });
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active" });
  expect((await use(save)).note).toBeUndefined();
  expect(desktop.commands().slice(-3)).toEqual(["waitForGap", "click", "screenshot"]);

  desktop.failures.text = "takeover";
  expect((await use(typeName)).note).toContain("may be incomplete");
  desktop.failures.waitForGap = "personActive";
  expect((await use(typeName)).note).toContain("has not paused long enough");
  expect(desktop.commands().slice(-2)).toEqual(["waitForGap", "screenshot"]);
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active" });
  expect(desktop.commands().filter((command) => command === "resume")).toHaveLength(1);
});

sharedTest("sharing the computer, a step the person returned before waits for their next pause and gives up after a few", async ({ desktop, use }) => {
  await use(look);
  desktop.failures.text = "personActive";
  desktop.beforeReply.text = () => expect(desktop.controller.mayEchoInput()).toBe(true);
  expect((await use(typeName)).note).toBeUndefined();
  expect(desktop.commands().slice(-5)).toEqual(["waitForGap", "text", "waitForGap", "text", "screenshot"]);

  const before = desktop.requests.length;
  desktop.failures.click = Array<ComputerHelperError>(4).fill("personActive");
  expect((await use(save)).note).toContain("Nothing was done");
  expect(desktop.commands().slice(before)).toEqual([...Array(4).fill(["waitForGap", "click"]).flat(), "screenshot"]);
});

sharedTest("sharing the computer, a text the person cut short still counts for what is typed next", async ({ desktop, use, decide }) => {
  await use(look);
  desktop.failures.text = "takeover";
  expect((await use({ ...typeName, text: "git push --for" })).note).toContain("may be incomplete");
  const rest = use({ ...typeName, text: "ce origin main" });
  await decide(false);
  await expect(rest).rejects.toThrow(agentRefusals.action);
  expect(desktop.commands().filter((command) => command === "text")).toHaveLength(1);
});

sharedTest("sharing the computer, what a touch cannot do uses the real mouse", async ({ desktop, use }) => {
  await use(look);
  const drag = { type: "drag", x: 10, y: 20, toX: 90, toY: 20, target: "Cartão", purpose: "Mover o cartão", critical: false } as const;
  const steps = [{ ...save, button: "right" }, { ...save, count: 3 }, { ...save, usesMouse: true }, drag, { ...typeName, usesMouse: true }];
  for (const step of steps) {
    const before = desktop.requests.length;
    await use(step);
    const sent = desktop.requests.slice(before);
    expect(sent.map((request) => request.command)).toEqual(["waitForGap", step.type, "screenshot"]);
    expect(sent[1]).not.toHaveProperty("touch");
  }
});

sharedTest("sharing the computer, Pause holds the agent until Resume and pointing waits for the person to finish", async ({ host, desktop, use }) => {
  await use(look);
  desktop.controller.set("pause");
  expect(host.snapshot().computerControl).toMatchObject({ phase: "paused", isHeld: true });
  const held = use(save);
  await Bun.sleep(20);
  expect(desktop.commands().at(-1)).toBe("pause");
  desktop.controller.set("resume");
  expect((await held).note).toContain("control is back with you");
  expect(desktop.commands()).not.toContain("click");
  expect(desktop.requests.findLast((request) => request.command === "resume")).toEqual({ command: "resume", afterIdleMs: undefined });

  desktop.timing.guideWaitMs = 2_000;
  const pointing = use(askForPassword);
  await until(() => desktop.commands().at(-1) === "point");
  desktop.emit({ event: "takeover" });
  expect((await pointing).note).toContain("after you pointed");
  expect(desktop.requests.slice(-2)).toEqual([
    { command: "resume", afterIdleMs: desktop.timing.idleBeforeReturnMs },
    { command: "screenshot", screen: 0 },
  ]);
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active" });

  desktop.beforeReply.point = () => desktop.emit({ event: "takeover" });
  expect((await use(askForPassword)).note).toContain("after you pointed");
});

sharedTest("sharing the computer, Pause pressed while the agent waits to come back after pointing stays until Resume", async ({ host, desktop, use }) => {
  await use(look);
  desktop.timing.guideWaitMs = 2_000;
  const quiet = Promise.withResolvers<void>();
  desktop.beforeReply.resume = () => quiet.promise;
  const pointing = use(askForPassword);
  await until(() => desktop.commands().at(-1) === "point");
  desktop.emit({ event: "takeover" });
  await until(() => desktop.commands().at(-1) === "resume");
  desktop.controller.set("pause");
  quiet.resolve();
  await Bun.sleep(20);
  expect(host.snapshot().computerControl).toMatchObject({ phase: "paused", isHeld: true });
  expect(desktop.commands().slice(-2)).toEqual(["pause", "pause"]);
  desktop.controller.set("resume");
  expect((await pointing).note).toContain("after you pointed");
  expect(host.snapshot().computerControl).toMatchObject({ phase: "active" });
});

sessionTest("an agent that releases the computer while the person holds it paused cannot take it again in the turn", "auto", async ({ desktop, use }) => {
  await use(look);
  desktop.controller.set("pause");
  await use({ type: "release" });
  await expect(use(look)).rejects.toThrow(agentRefusals.stopped);
  expect(desktop.commands().filter((command) => command === "start")).toHaveLength(1);
});

sessionTest("taking the mouse while a critical target is being marked asks nothing and sends nothing", "auto", async ({ core, desktop, use }) => {
  await use(look);
  desktop.beforeReply.point = () => desktop.emit({ event: "takeover" });
  expect((await use(erase)).note).toContain("control is back with you");
  expect(core.permissions).toEqual([]);
  expect(desktop.commands()).not.toContain("click");
});

sessionTest("a step that arrives while another is still running looks at the screen instead of acting", "auto", async ({ desktop, use }) => {
  await use(look);
  const [first, late] = await Promise.all([use(save), use(save)]);
  expect(first.note).toBeUndefined();
  expect(late.note).toContain("had not seen the screen");
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);
});

sessionTest("an approved step is dropped when the screen no longer matches", "auto", async ({ desktop, use, decide }) => {
  await use(look);
  desktop.failures.key = "screenChanged";
  const step = use({ type: "key", keys: "Delete", purpose: "Limpar a seleção", critical: false });
  await decide(true);
  expect((await step).note).toContain("screen changed");
  expect(desktop.requests.find((request) => request.command === "key")).toMatchObject({ mustStayUnchanged: "screen" });
});

sessionTest("stopping kills the helper, refuses the open approval and blocks the rest of the turn", "auto", async ({ host, core, desktop, use, startTurn, endTurn }) => {
  await use(look);
  const step = use(erase);
  await until(() => core.permissions.length > 0);
  await desktop.controller.set("stop");
  await expect(step).rejects.toThrow("stopped computer control");
  expect(desktop.kills()).toBe(1);
  expect(core.permissions).toEqual([]);
  expect(host.snapshot().computerControl).toBeUndefined();
  await expect(use(look)).rejects.toThrow("stopped computer control");
  await endTurn();
  await startTurn();
  await use(look);
});

sessionTest("stopping one agent also stops the others of the same conversation for the rest of the turn", "auto", async ({ core, desktop, use }) => {
  const delegate = Object.assign(Object.create(core.main), { id: "delegate", depth: 1, busy: new Promise<void>(() => {}), task: { changeSet: {} } });
  core.actors.set(delegate.id, delegate);
  try {
    await use(look);
    await desktop.controller.set("stop");
    const attempt = core.computerControl!.perform(delegate.id, look as never);
    await expect(attempt).rejects.toThrow("stopped computer control");
  } finally {
    core.actors.delete(delegate.id);
  }
});

sessionTest("an agent that calls while control is being returned waits instead of asking for it", "auto", async ({ core, desktop, use }) => {
  await use(look);
  desktop.controller.set("pause");
  const quiet = Promise.withResolvers<void>();
  desktop.beforeReply.resume = () => quiet.promise;
  desktop.controller.set("resume");
  const step = use(look);
  await Bun.sleep(50);
  expect(core.permissions).toEqual([]);
  expect(desktop.commands().at(-1)).toBe("resume");
  quiet.resolve();
  expect((await step).jpeg).toBeTruthy();
});

sessionTest("a helper that cannot continue frees the computer", "auto", async ({ host, desktop, use }) => {
  await use(look);
  desktop.failures.screenshot = "unavailable";
  await expect(use(look)).rejects.toThrow("Take a new screenshot to start again");
  expect(desktop.kills()).toBe(1);
  expect(host.snapshot().computerControl).toBeUndefined();
  expect((await use(look)).jpeg).toBeTruthy();
});

sessionTest("every guarded window command exists", "auto", async ({ host }) => {
  const handlers = Object.keys(host.handlers);
  expect(authorityCommands.filter((command) => !handlers.includes(command))).toEqual([]);
});

sessionTest("the pointer identifies the proposed action only while approval is pending", "auto", async ({ host, core, use, decide, desktop }) => {
  await use(look);
  expect(host.snapshot().computerControl?.activity).toBe("screenshot");
  const pending = use({ ...save, type: "drag", x: 640, y: 200, toX: 320, toY: 600, critical: true });
  await until(() => core.permissions.length === 1);
  expect(host.snapshot().computerControl).toMatchObject({
    activity: "drag",
    preview: { x: 0.5, y: 0.25, monitor: { x: 1920, y: 0, width: 2560, height: 1600, scale: 1 }, destination: { x: 0.25, y: 0.75 } },
  });
  expect(desktop.commands()).not.toContain("drag");
  await decide(false);
  await expect(pending).rejects.toThrow("refused");
  expect(host.snapshot().computerControl?.preview).toBeUndefined();
});

sessionTest("the system's own stop button ends the control", "auto", async ({ host, desktop, use }) => {
  await use(look);
  desktop.emit({ event: "closed" });
  expect(host.snapshot().computerControl).toBeUndefined();
  await expect(use(look)).rejects.toThrow("stopped computer control");
});

sessionTest("control ends with the turn", "auto", async ({ host, desktop, use, endTurn }) => {
  await use(look);
  await endTurn();
  await until(() => desktop.kills() === 1);
  expect(host.snapshot().computerControl).toBeUndefined();
});

sessionTest("a session in Plan mode, or with the extension off, cannot use the computer", "auto", async ({ core, host, use }) => {
  core.store.setPreference(computerControlEnabledKey, "0");
  await expect(use(look)).rejects.toThrow();
  core.store.setPreference(computerControlEnabledKey, "1");
  core.conversation.mode = "plan";
  expect(host.snapshot().canControlComputer).toBe(false);
  await expect(use(look)).rejects.toThrow();
  core.conversation.mode = "auto";
  expect((await use(look)).jpeg).toBeTruthy();
});

test("only one conversation uses the computer at a time", async () => {
  const first = await openSession("auto");
  const second = await openSession("auto");
  try {
    second.core.computerControl = first.desktop.attach(second.core);
    await first.use(look);
    await expect(second.use(look)).rejects.toThrow("is using the computer");
    await first.use({ type: "release" });
    expect(first.desktop.kills()).toBe(1);
    await second.use(look);
  } finally {
    await first.shutdown();
    await second.shutdown();
  }
}, 15_000);

sessionTest("MCP delivers fresh screenshots and carries a sequence through a single permission", "auto", async ({ core, decide, desktop }) => {
  const client = new Client({ name: "computer-control", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ ...core.bridgeFor!(core.main), stderr: "pipe" }));
    const computer = (await client.listTools()).tools.find((tool) => tool.name === "control_computer");
    expect(computer?.inputSchema.properties).toHaveProperty("next");
    expect(computer?.inputSchema.properties).toHaveProperty("context");
    const { content } = await client.callTool({ name: "control_computer", arguments: look }) as { content: { type: string; data?: string; text?: string }[] };
    expect(content.map((part) => part.type)).toEqual(["image", "text"]);
    expect(content[0]!.data).toBe("c2NyZWVu");
    expect(JSON.parse(content[1]!.text!)).toEqual({ width: 1280, height: 800 });
    const sequence = client.callTool({ name: "control_computer", arguments: publishSequence });
    expect((await decide(true)).title).toBe(sequenceTitle);
    const intermediate = await sequence;
    expect(intermediate.isError).not.toBe(true);
    expect(JSON.stringify(intermediate.content)).toContain("Only this one ran");
    const second = await client.callTool({ name: "control_computer", arguments: confirm });
    expect(second.isError).not.toBe(true);
    expect(desktop.commands().slice(-4)).toEqual(["click", "screenshot", "click", "screenshot"]);
  } finally {
    await client.close();
  }
});

test("a click of the agent cannot answer an approval, send a message or switch to automatic", () => {
  const calls: string[] = [];
  let mayEchoInput = true;
  const record = (name: string) => (_input: unknown) => void calls.push(name);
  const handlers = ignoreAgentInput(
    {
      answerPermission: record("answer"),
      computerControlAnswer: record("control"),
      autopilotAnswer: record("screen"),
      submit: record("submit"),
      plugin: record("plugin"),
      computerControlSet: record("stop"),
      setAutoDelegate: record("delegate"),
      setReviewDeliveries: record("review"),
      setAutoEscalate: record("escalate"),
      setRoutingLearning: record("learning"),
    },
    { mayEchoInput: () => mayEchoInput },
  );
  const setMode = { id: "computer-control", name: "setMode", input: { mode: "auto" } };
  expect(() => handlers.answerPermission({})).toThrow();
  expect(() => handlers.computerControlAnswer({ allow: true, automatic: true })).toThrow();
  expect(() => handlers.autopilotAnswer({ allow: true, automatic: true })).toThrow();
  expect(() => handlers.computerControlAnswer({ allow: true, bypass: true })).toThrow();
  expect(() => handlers.autopilotAnswer({ allow: true, bypass: true })).toThrow();
  expect(() => handlers.submit({})).toThrow();
  for (const command of ["setAutoDelegate", "setReviewDeliveries", "setAutoEscalate", "setRoutingLearning"] as const)
    expect(() => handlers[command]({})).toThrow();
  expect(() => handlers.plugin(setMode)).toThrow();
  handlers.plugin({ id: "git", name: "status" });
  handlers.computerControlSet({ action: "stop" });
  expect(calls).toEqual(["plugin", "stop"]);
  mayEchoInput = false;
  handlers.answerPermission({});
  expect(calls.at(-1)).toBe("answer");
});

test("helper replies reach their own request and its end rejects the open ones", async () => {
  const events: ComputerHelperEvent[] = [];
  const replies = new ComputerHelperReplies((event) => events.push(event));
  const first = replies.expect();
  const second = replies.expect();
  const third = replies.expect();
  replies.receive(JSON.stringify({ id: second.id, error: "takeover" }));
  replies.receive(JSON.stringify({ event: "takeover" }));
  replies.receive(JSON.stringify({ id: first.id, result: null }));
  expect(await first.reply).toBeNull();
  await expect(second.reply).rejects.toMatchObject({ code: "takeover" });
  replies.receive(JSON.stringify({ event: "returning", remainingMs: 4600 }));
  expect(events).toEqual([{ event: "takeover" }, { event: "returning", remainingMs: 4600 }]);
  replies.rejectAll(new ComputerHelperFailure("closed"));
  await expect(third.reply).rejects.toMatchObject({ code: "closed" });
});

test("the phone can answer an approval and cannot drive the control", () => {
  expect(remoteCommands.some((command) => command.startsWith("computerControl"))).toBe(false);
});

test("window commands stay ignored for as long as an input is being sent", async () => {
  const controller = new ComputerController(() => ({ request: async () => null, kill() {} }), () => true);
  const typing = Promise.withResolvers<void>();
  expect(controller.mayEchoInput()).toBe(false);
  const sent = controller.duringInput(() => typing.promise);
  expect(controller.mayEchoInput()).toBe(true);
  typing.reject(new Error("takeover"));
  await expect(sent).rejects.toThrow("takeover");
  expect(controller.mayEchoInput()).toBe(true);
});

test("only an explicit, unambiguous bypass choice selects bypass", () => {
  const answer = { id: "request", allow: true };
  expect(readPermissionMode(answer)).toBeUndefined();
  expect(readPermissionMode({ ...answer, automatic: true })).toBe("on");
  expect(readPermissionMode({ ...answer, bypass: true })).toBe("bypass");
  expect(readPermissionMode({ ...answer, automatic: true, bypass: true })).toBeUndefined();
  expect(readPermissionMode({ ...answer, bypass: "true" as unknown as boolean })).toBeUndefined();
});

sessionTest("bypass covers critical inputs without consulting AI only for the current control", "ask", async ({ core, desktop, use, decide, native }) => {
  const start = use(look);
  await until(() => core.permissions.length === 1);
  desktop.controller.answer(core.permissions[0]!.id, true, true, "bypass");
  await start;
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
  const denied = use(erase);
  await decide(false);
  await expect(denied).rejects.toThrow("refused");
  const first = use({ ...save, critical: true });
  await until(() => core.permissions.length === 1);
  desktop.controller.answer("stale", true, false, "bypass");
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
  desktop.controller.answer(core.permissions[0]!.id, true, false, "bypass");
  await first;
  expect(core.computerControl?.state()?.automaticPermissions).toBe("bypass");
  expect(core.store.preference(computerControlModeKey)).toBe("ask");
  await expect(use(erase)).rejects.toThrow("refused");
  await use({ ...save, critical: true });
  await use({ ...typeName, critical: true });
  await use({ type: "key", keys: "Ctrl+Enter", purpose: "Enviar", critical: true });
  await use(publishSequence);
  expect(core.permissions).toHaveLength(0);
  expect(native.claude.sessions.some((session) => session.options.readOnly)).toBe(false);
  expect(desktop.requests.at(-2)).toMatchObject({ command: "click", mustStayUnchanged: "screen" });
  desktop.controller.set("manual");
  const pending = use(confirm);
  await decide(true);
  await pending;
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
});

sharedTest("revoking bypass before a shared input is sent cancels it and release resets the mode", async ({ core, desktop, use }) => {
  await use(look);
  const enableBypass = async () => {
    const pending = use(erase);
    await until(() => core.permissions.length === 1);
    desktop.controller.answer(core.permissions[0]!.id, true, false, "bypass");
    await pending;
  };
  await enableBypass();
  desktop.beforeReply.waitForGap = () => desktop.controller.set("manual");
  await expect(use(erase)).rejects.toThrow("turned off");
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);
  await enableBypass();
  await use({ type: "release" });
  await use(look);
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
});

sessionTest("automatic permissions check each eligible click with the conversation model and expire on release", "ask", async ({ core, native, desktop, use, decide }) => {
  const first = use(look);
  await until(() => core.permissions.length === 1);
  desktop.controller.answer(core.permissions[0]!.id, true, false, "on");
  await first;
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();

  const action = { ...save, critical: true };
  const request = use(action);
  await until(() => core.permissions.length === 1);
  desktop.controller.answer("stale", true, false, "on");
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
  desktop.controller.answer(core.permissions[0]!.id, true, false, "on");
  await request;
  expect(core.store.preference(computerControlModeKey)).toBe("ask");
  expect(core.computerControl?.state()?.automaticPermissions).toBe("on");

  const approved = use(action);
  await until(() => !!native.claude.sessions.at(-1)?.options.readOnly && !!native.claude.sessions.at(-1)?.wait);
  const evaluation = native.claude.sessions.at(-1)!;
  expect(evaluation.options).toMatchObject({ mode: "plan", canReadWorkspace: false });
  expect(evaluation.options.model).toBe(core.identity(core.main).model ?? core.conversation.model);
  expect(evaluation.options.bridge).toBeUndefined();
  expect(core.computerControl?.state()?.automaticPermissions).toBe("evaluating");
  expect(core.permissions).toHaveLength(0);
  expect(JSON.parse(evaluation.prompts[0]!)).toMatchObject({ task: "Use o computador", click: { target: "Salvar" } });
  evaluation.wait!.resolve({ status: "completed", text: "ALLOW" });
  await approved;
  expect(desktop.requests.at(-2)).toMatchObject({ command: "click", mustStayUnchanged: "screen" });

  const uncertain = use(action);
  await until(() => native.claude.sessions.at(-1) !== evaluation && !!native.claude.sessions.at(-1)?.wait);
  native.claude.sessions.at(-1)!.wait!.resolve({ status: "completed", text: "ALLOW, maybe" });
  await decide(false);
  await expect(uncertain).rejects.toThrow("refused");
  await expect(use(action)).rejects.toThrow("refused");
  const destructive = use(erase);
  await decide(false);
  await expect(destructive).rejects.toThrow("refused");
  await use({ type: "release" });
  const again = use(look);
  await decide(true);
  await again;
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
});

sessionTest("turning off automatic permissions interrupts a pending decision and asks the person", "auto", async ({ core, native, desktop, use, decide }) => {
  await use(look);
  const action = { ...save, critical: true };
  const initial = use(action);
  await until(() => core.permissions.length === 1);
  desktop.controller.answer(core.permissions[0]!.id, true, false, "on");
  await initial;
  const pending = use(action);
  await until(() => core.computerControl?.state()?.automaticPermissions === "evaluating" && !!native.claude.sessions.at(-1)?.wait);
  desktop.controller.set("manual");
  await decide(false);
  await expect(pending).rejects.toThrow("refused");
  expect(core.computerControl?.state()?.automaticPermissions).toBeUndefined();
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);
});

sessionTest("revoking automatic permission during the wait for a mouse pause cancels the approved click", "auto", async ({ core, native, desktop, use }) => {
  await use(look);
  const action = { ...save, critical: true };
  const initial = use(action);
  await until(() => core.permissions.length === 1);
  desktop.controller.answer(core.permissions[0]!.id, true, false, "on");
  await initial;
  const reachedGap = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  desktop.beforeReply.waitForGap = () => {
    reachedGap.resolve();
    return paused.promise;
  };
  const pending = use(action);
  await until(() => !!native.claude.sessions.at(-1)?.options.readOnly && !!native.claude.sessions.at(-1)?.wait);
  native.claude.sessions.at(-1)!.wait!.resolve({ status: "completed", text: "ALLOW" });
  await reachedGap.promise;
  desktop.controller.set("manual");
  paused.resolve();
  await expect(pending).rejects.toThrow("turned off");
  expect(desktop.commands().filter((command) => command === "click")).toHaveLength(1);
}, true);
