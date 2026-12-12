import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentManifest, agentManifests } from "../../src/adapters/engines/manifest";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import type { EngineId } from "../../src/domain/types";
import { remoteCommands } from "../src/contracts/remote";
import { Host } from "../src/host/host";
import { RemoteConnection } from "../src/host/services/remote";
import { agentName } from "../src/remote-page/design/agents";
import { remoteBridge } from "../src/remote-page/host/remote-bridge";
import { t } from "../src/remote-page/i18n/registry";
import * as store from "../src/remote-page/host/store";
import { Rich } from "../src/remote-page/conversation/rich";
import { RemoteApp } from "../src/remote-page/root/RemoteApp";
import { SessionList, rowFromSummary } from "../src/remote-page/screens/sessions/session-list";
import { Orchestrator } from "../src/remote-page/screens/orchestrator/orchestrator-view";
import { UsageWindowMeter } from "../src/remote-page/screens/usage/usage-view";

const POLL_INTERVAL_MILLISECONDS = 1500;
const PAGE_GLOBALS = ["location", "history", "sessionStorage", "document", "fetch"] as const;
const page = globalThis as unknown as Record<string, unknown>;
const globalsBeforeTheTest = Object.fromEntries(PAGE_GLOBALS.map((name) => [name, page[name]]));
const cleanup: (() => Promise<unknown> | unknown)[] = [];
const pageLinkSteps: string[] = [];
const ASKED = "asked ";
const ANSWERED = "answered ";
const requestedCommands = () =>
  pageLinkSteps.filter((step) => step.startsWith(ASKED)).map((step) => step.slice(ASKED.length));
let answerPageRequest: (input: string, init?: RequestInit) => Promise<Response>;
const shippedAgents = Object.keys(agentManifests) as EngineId[];
let host: Host;

const renderPage = () => renderToStaticMarkup(createElement(RemoteApp));
const isIdle = () => !host.core.switching && !host.snapshot().switching && !host.snapshot().principal.busy;
const refreshPage = () => store.call("ready");

function installPageGlobals(pageUrl: URL) {
  const stored = new Map<string, string>();
  const serverFetch = fetch;
  page.location = { hash: pageUrl.hash, pathname: pageUrl.pathname };
  page.history = { replaceState() {} };
  page.sessionStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  page.document = {
    hidden: false,
    hasFocus: () => true,
    documentElement: {
      lang: "",
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: { toggle() {} },
    },
  };
  answerPageRequest = (input, init) => serverFetch(new URL(input, pageUrl.origin), init);
  page.fetch = async (input: string, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body)).name as string;
    pageLinkSteps.push(ASKED + command);
    const response = await answerPageRequest(input, init);
    pageLinkSteps.push(ANSWERED + command);
    return response;
  };
}

beforeAll(async () => {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    native: fakeAdapters(),
    statePath: join(harness.directory, "state/db"),
    rtk: { executable: null, home: join(harness.directory, "home") },
    pickFiles: async () => [],
    pickFolder: async () => undefined,
    window() {},
    openExternal() {},
    newWindow() {},
    zoom() {},
    emit() {},
  });
  await host.start();
  cleanup.push(() => host.shutdown());
  for (const agent of shippedAgents) host.plugins.setConnected(agent, true);
  await host.handlers.ready(undefined);
  await Bun.write(join(harness.directory, "page/remote.html"), "<html></html>");
  const remote = new RemoteConnection({
    assets: join(harness.directory, "page"),
    addresses: () => [{ name: "fixture", address: "127.0.0.1" }],
    call: (request) => host.remoteCall(request),
  });
  cleanup.push(() => remote.stop());
  const status = await remote.start("127.0.0.1");
  installPageGlobals(new URL(status.url!));
  await store.boot(async () => remoteBridge());
});

afterAll(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
  for (const name of PAGE_GLOBALS) {
    if (globalsBeforeTheTest[name] === undefined) delete page[name];
    else page[name] = globalsBeforeTheTest[name];
  }
});

test("the page boots from the host over the remote link and names every agent from its manifest", () => {
  const snapshot = store.currentSnapshot();
  expect(snapshot.conversation.id).toBe(host.core.conversation.id);
  expect(snapshot.plugins.map((plugin) => plugin.id).sort()).toEqual([...shippedAgents].sort());
  for (const manifest of Object.values(agentManifests)) expect(agentName(manifest.id)).toBe(manifest.name);
  const markup = renderPage();
  expect(markup).toContain(snapshot.conversation.workspace.name);
  expect(markup).toContain(agentManifest(snapshot.conversation.engine).name);
});

test("a prompt sent from the page runs on the host and its reply comes back in the transcript", async () => {
  const engine = store.currentSnapshot().conversation.engine;
  await store.call("submit", { text: "Diga olá pelo celular" });
  await until(isIdle, 8000);
  await refreshPage();
  const markup = renderPage();
  expect(markup).toContain("Diga olá pelo celular");
  expect(markup).toContain(`Reply ${engine}`);
});

test("switching the agent from the page switches it on the host, and the page shows the new one", async () => {
  await store.call("configure", { engine: "claude" });
  await until(isIdle, 8000);
  await refreshPage();
  expect(host.core.conversation.engine).toBe("claude");
  expect(store.currentSnapshot().conversation.engine).toBe("claude");
  expect(renderPage()).toContain(agentManifests.claude.name);
});

test("after a command the page reads the state again, even with an older read still on its way", async () => {
  const answerAtOnce = answerPageRequest;
  const commandAnswered = Promise.withResolvers<void>();
  let isOlderReadHeld = false;
  answerPageRequest = async (input, init) => {
    const response = await answerAtOnce(input, init);
    const command = JSON.parse(String(init?.body)).name as string;
    if (command === "usageRefresh") commandAnswered.resolve();
    if (command === "ready" && !isOlderReadHeld) {
      isOlderReadHeld = true;
      await commandAnswered.promise;
    }
    return response;
  };
  const olderRead = refreshPage();
  await store.call("usageRefresh");
  await olderRead;
  answerPageRequest = answerAtOnce;
  const stepsAfterTheCommand = pageLinkSteps.slice(pageLinkSteps.lastIndexOf(`${ANSWERED}usageRefresh`));
  expect(stepsAfterTheCommand).toContain(`${ASKED}ready`);
});

test("the page renames, stars, snoozes and archives a session of the computer through the remote link", async () => {
  const id = host.core.conversation.id;
  const sessionOnTheComputer = async () => (await store.call("sessions")).find((session) => session.id === id)!;
  await store.call("sessionRename", { id, title: "Renomeada no celular" });
  await store.call("setSessionStarred", { id, starred: true });
  expect(await sessionOnTheComputer()).toMatchObject({ title: "Renomeada no celular", starred: true });
  await expect(store.call("sessionSnooze", { id, snoozed: true, duration: "hour" })).resolves.toBeNull();
  await expect(store.call("sessionSnooze", { id, snoozed: false })).resolves.toBeNull();
  await store.call("sessionArchive", { id, archived: true });
  expect((await sessionOnTheComputer()).archived).toBe(true);
  await store.call("sessionArchive", { id, archived: false });
  await expect(store.call("sessionRename", { id, title: "   " })).rejects.toThrow();
  expect((await sessionOnTheComputer()).title).toBe("Renomeada no celular");
});

test("a failed session is visible in the remote header, session list and principal card", async () => {
  await store.call("sessionNew");
  await refreshPage();
  const sessionId = host.core.conversation.id;
  host.core.store.saveOperation(`principal:${sessionId}`, { status: "settled-error", message: "HTTP 503" });
  host.core.notice = "HTTP 503";
  await refreshPage();

  expect(renderPage()).toContain("bg-error");
  const sessions = await store.call("sessions");
  expect(sessions.find((session) => session.id === sessionId)?.state).toBe("failed");
  const sessionList = renderToStaticMarkup(createElement(SessionList, {
    label: "Sessions",
    sessions: sessions.map(rowFromSummary),
    disabled: false,
    onSelect() {},
  }));
  expect(sessionList).toContain(t("remote.failed"));
  const orchestrator = renderToStaticMarkup(createElement(Orchestrator, { disabled: false }));
  expect(orchestrator).toContain(t("orchestrator.state.failed"));
  expect(orchestrator).toContain("HTTP 503");
});

test("once the computer revokes the access the page says so and stops asking", async () => {
  answerPageRequest = async () => Response.json({ error: "revoked" }, { status: 401 });
  await expect(refreshPage()).rejects.toThrow("revoked");
  expect(renderPage()).toContain(t("remote.revoked"));
  const requestsWhenRevoked = requestedCommands().length;
  await Bun.sleep(POLL_INTERVAL_MILLISECONDS + 300);
  expect(requestedCommands()).toHaveLength(requestsWhenRevoked);
});

test("the page only asked for commands the remote protocol allows", () => {
  expect(requestedCommands()).toContain("ready");
  expect(requestedCommands()).toContain("submit");
  const allowedCommands: readonly string[] = remoteCommands;
  for (const command of requestedCommands()) expect(allowedCommands).toContain(command);
});

test("a reply written in markdown shows headings, lists, quotes and tables, not their raw marks", () => {
  const markup = renderToStaticMarkup(
    createElement(Rich, { text: "## Plano\n\n- um\n- dois\n\n1. a\n\n> nota\n\n| Nome | Valor |\n| --- | --- |\n| x | **1** |" }),
  );
  expect(markup).toContain("<h4>Plano</h4>");
  expect(markup).toContain("<ul><li>um</li><li>dois</li></ul>");
  expect(markup).toContain("<ol><li>a</li></ol>");
  expect(markup).toContain("<blockquote>nota</blockquote>");
  expect(markup).toContain("<th>Nome</th>");
  expect(markup).toContain("<td><strong>1</strong></td>");
  expect(markup).not.toContain("## ");
  expect(markup).not.toContain("| ---");
});

test("the reset of a usage window reads as a date in the page language, not as the raw timestamp", () => {
  const resetsAt = "2026-12-12T15:30:00.000Z";
  const markup = renderToStaticMarkup(
    createElement(UsageWindowMeter, { usageWindow: { name: "5 h", usedPercent: 40, resetsAt } }),
  );
  expect(markup).not.toContain(resetsAt);
  expect(markup).toContain("2026");
  const unreadable = renderToStaticMarkup(
    createElement(UsageWindowMeter, { usageWindow: { name: "5 h", usedPercent: 40, resetsAt: "amanhã cedo" } }),
  );
  expect(unreadable).toContain("amanhã cedo");
});
