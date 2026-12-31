import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentManifest, agentManifests } from "../../src/adapters/engines/manifest";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import type { EngineId } from "../../src/domain/types";
import { remoteCommands, type RemoteRequest, type RemoteState, type RemoteTranscriptCursor } from "../src/contracts/remote";
import { principalTranscriptRowLimit } from "../../src/application/coordinator";
import { Host } from "../src/host/host";
import { RemoteConnection } from "../src/host/services/remote";
import { agentName } from "../src/remote-page/design/agents";
import { remoteBridge } from "../src/remote-page/host/remote-bridge";
import { t } from "../src/remote-page/i18n/registry";
import * as store from "../src/remote-page/host/store";
import { Rich } from "../src/remote-page/conversation/rich";
import { PendingQuestion } from "../src/remote-page/conversation/pending-question";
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
const visibilityEvents = new EventTarget();
const networkEvents = new EventTarget();
const ASKED = "asked ";
const ANSWERED = "answered ";
const requestedCommands = () =>
  pageLinkSteps.filter((step) => step.startsWith(ASKED)).map((step) => step.slice(ASKED.length));
let answerPageRequest: (input: string, init?: RequestInit) => Promise<Response>;
let pageToken: string;
const shippedAgents = Object.keys(agentManifests) as EngineId[];
let host: Host;
const adapters = fakeAdapters();

const renderPage = () => renderToStaticMarkup(createElement(RemoteApp));
const isIdle = () => !host.core.switching && !host.snapshot().switching && !host.snapshot().principal.busy;
const refreshPage = () => store.call("ready");

function installPageGlobals(pageUrl: URL) {
  const stored = new Map<string, string>();
  const serverFetch = fetch;
  page.location = { hash: pageUrl.hash, pathname: pageUrl.pathname };
  pageToken = new URLSearchParams(pageUrl.hash.slice(1)).get("token")!;
  page.history = { replaceState() {} };
  page.sessionStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  page.document = {
    defaultView: networkEvents,
    hidden: false,
    addEventListener: visibilityEvents.addEventListener.bind(visibilityEvents),
    removeEventListener: visibilityEvents.removeEventListener.bind(visibilityEvents),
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

async function readTranscriptState(
  transcriptCursor?: RemoteTranscriptCursor | null,
  rootId = host.core.conversation.workspace.activeRootId,
): Promise<RemoteState> {
  const response = await answerPageRequest("/api/remote", {
    method: "POST",
    headers: { Authorization: `Bearer ${pageToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "ready",
      requestId: crypto.randomUUID(),
      conversationId: host.core.conversation.id,
      rootId,
      transcriptCursor,
    }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()).result;
}

beforeAll(async () => {
  const harness = await fixture();
  cleanup.push(harness.cleanup);
  host = new Host({
    version: "test",
    invocation: { command: "true", args: [] },
    workspace: harness.repo,
    native: adapters,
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

test("the phone opens the computer conversation with a direct route back to sessions", () => {
  const markup = renderPage();
  expect(markup).toContain('data-phone="agent"');
  expect(markup).toContain('<main class="remote-main" aria-labelledby="remote-title">');
  expect(markup).toContain('id="remote-title"');
  expect(markup).toContain(`aria-label="${t("remote.back")}"`);
  expect(markup).toContain(`aria-label="${t("remote.more")}"`);
  expect(markup).toContain(`aria-label="${t("remote.prompt")}"`);
  expect(markup).not.toContain('role="tablist"');
  expect(markup).not.toContain("remote-session-browser");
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

test("remote steering and queue priority are bound to the displayed turn", async () => {
  const adapter = adapters[host.core.main.engine as keyof typeof adapters];
  adapter.hold = true;
  try {
    await store.call("submit", { text: "Work until interrupted" });
    await until(() => !!adapter.sessions.at(-1)?.wait);
    await refreshPage();
    const startedAt = store.currentSnapshot().principal.startedAt!;
    expect(startedAt).toBeNumber();
    await expect(store.call("steer", { text: "Old turn", startedAt: startedAt - 1 })).rejects.toThrow();
    await expect(store.call("steer", { text: "/settings", startedAt })).rejects.toThrow();
    await store.call("steer", { text: "Check the UI", startedAt });
    expect(adapter.sessions.at(-1)!.steered).toEqual(["Check the UI"]);
    await store.call("submit", { text: "Priority request" });
    const queued = store.currentSnapshot().queue[0]!;
    await expect(store.call("queueSendNow", { id: queued.id, startedAt: startedAt - 1 })).rejects.toThrow();
    expect(host.core.queuedMessages).toHaveLength(1);
    adapter.hold = false;
    await store.call("queueSendNow", { id: queued.id, startedAt });
    await until(isIdle, 8000);
    expect(host.core.queuedMessages).toHaveLength(0);
    expect(adapter.sessions.at(-1)!.prompts.at(-1)).toContain("Priority request");
  } finally {
    adapter.hold = false;
    if (host.core.main.busy) await host.core.stopMain();
    await refreshPage();
  }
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

test("the remote link sends no unchanged rows and lets phones advance from different revisions", async () => {
  const { conversation, main, store: database } = host.core;
  for (let index = 0; index < principalTranscriptRowLimit; index++)
    database.addMessage(conversation.id, main.id, { role: "assistant", content: `Window row ${index}` });

  const initial = await readTranscriptState(null);
  expect(initial.transcript.rows).toHaveLength(principalTranscriptRowLimit);
  const cursor = initial.transcriptCursor!;
  expect(await readTranscriptState(cursor)).toMatchObject({
    transcriptCursor: cursor,
    transcriptBaseRevision: cursor.revision,
    transcript: { reset: false, rows: [] },
  });

  const streamedId = initial.transcript.rows.at(-1)!.id;
  database.updateMessage(streamedId, "Streaming first part");
  const streamed = await readTranscriptState(cursor);
  expect(streamed.transcript.rows).toEqual([
    expect.objectContaining({ id: streamedId, text: "Streaming first part" }),
  ]);
  database.updateMessage(streamedId, "Streaming final part");
  const appendedId = database.addMessage(conversation.id, main.id, { role: "assistant", content: "Appended row" });
  database.addMessage(conversation.id, "call:private", { role: "assistant", content: "Private call" });
  const expected = host.core.messages();
  for (const base of [initial, streamed]) {
    const next = await readTranscriptState(base.transcriptCursor);
    expect(next.transcriptBaseRevision).toBe(base.transcriptCursor?.revision);
    expect(next.transcript.rows.map(({ id }) => id)).toEqual([streamedId, appendedId]);
    expect(next.transcript.firstVisibleMessageId).toBe(expected[0]!.id);
    const heldRows = store.mergeTranscript(initial.transcript.rows, base.transcript);
    expect(store.mergeTranscript(heldRows, next.transcript)).toEqual(expected);
  }

  const legacy = await readTranscriptState();
  expect(legacy.transcriptCursor).toBeUndefined();
  expect(legacy.transcript).toEqual({ conversationId: conversation.id, reset: true, rows: expected });
});

test("unknown, malformed, future and out-of-scope cursors get a full reset", async () => {
  const cursor = (await readTranscriptState(null)).transcriptCursor!;
  const expected = host.core.messages();
  for (const invalidCursor of [
    { ...cursor, generation: crypto.randomUUID() },
    { ...cursor, revision: -1 },
    { ...cursor, revision: cursor.revision + 1 },
    "invalid" as unknown as RemoteTranscriptCursor,
  ]) {
    const response = await readTranscriptState(invalidCursor);
    expect(response.transcript).toMatchObject({ reset: true, rows: expected });
    expect(response.transcriptBaseRevision).toBeUndefined();
  }
  const response = await readTranscriptState(cursor, "previous-root");
  expect(response.transcript).toMatchObject({ reset: true, rows: expected });
});

test("changing sender.reply alone sends a delta and updates the phone transcript", async () => {
  const { conversation, main, store: database } = host.core;
  const sender = { id: main.id, name: "Agent", engine: main.engine };
  const text = "Reply with stable text";
  const messageId = database.addMessage(conversation.id, main.id, {
    role: "assistant",
    content: text,
    engine: main.engine,
    sender,
  });

  function PhoneTranscript() {
    const message = store.useTranscript().find(({ id }) => id === messageId);
    return createElement("output", null, JSON.stringify(message?.sender));
  }

  const readPhoneSender = () => renderToStaticMarkup(createElement(PhoneTranscript));
  const updatedSender = { ...sender, reply: { messageId: 2 } };
  const connection = new Database(database.path);
  try {
    const writeSender = connection.query("UPDATE messages SET sender = ? WHERE id = ?");
    writeSender.run(JSON.stringify({ ...sender, reply: { messageId: 1 } }), messageId);
    await refreshPage();
    expect(readPhoneSender()).toContain("&quot;messageId&quot;:1");
    writeSender.run(JSON.stringify(updatedSender), messageId);
  } finally {
    connection.close();
  }

  const { transcript } = await refreshPage();
  expect(transcript.reset).toBe(false);
  expect(transcript.rows).toEqual([
    expect.objectContaining({ id: messageId, text, sender: updatedSender }),
  ]);
  expect(readPhoneSender()).toContain("&quot;messageId&quot;:2");
});

test("a streaming phone receives only the Unicode suffix and restores the whole message locally", async () => {
  const { conversation, main, store: database } = host.core;
  const messageId = database.addMessage(conversation.id, main.id, { role: "assistant", content: "Olá 🧑" });
  await refreshPage();
  database.updateMessage(messageId, "Olá 🧑‍💻, mundo!");
  const answerAtOnce = answerPageRequest;
  let wire: RemoteState | undefined;
  answerPageRequest = async (input, init) => {
    const response = await answerAtOnce(input, init);
    wire = (await response.clone().json()).result;
    return response;
  };
  try {
    const { transcript } = await refreshPage();
    expect(wire!.transcript.rows).toEqual([]);
    expect(wire!.transcript.appends).toEqual([{ id: messageId, text: "‍💻, mundo!" }]);
    expect(transcript.rows[0]?.text).toBe("Olá 🧑‍💻, mundo!");
    expect(renderPage()).toContain("Olá 🧑‍💻, mundo!");
  } finally {
    answerPageRequest = answerAtOnce;
  }
});

test("removing a row inside the current window resets phones on the old generation", async () => {
  const { conversation, main, store: database } = host.core;
  const removedId = database.addMessage(conversation.id, main.id, { role: "assistant", content: "Removed row" });
  database.addMessage(conversation.id, main.id, { role: "assistant", content: "Retained row" });
  const initial = await readTranscriptState(null);
  const connection = new Database(database.path);
  try {
    connection.query("DELETE FROM messages WHERE id = ?").run(removedId);
  } finally {
    connection.close();
  }
  const reset = await readTranscriptState(initial.transcriptCursor);
  expect(reset.transcript).toMatchObject({ reset: true, rows: host.core.messages() });
  expect(reset.transcript.rows.some(({ id }) => id === removedId)).toBe(false);
  expect(reset.transcriptCursor?.generation).not.toBe(initial.transcriptCursor?.generation);
});

test("the phone accepts the full transcript response from a legacy host", async () => {
  const answerAtOnce = answerPageRequest;
  answerPageRequest = (input, init) => {
    const { transcriptCursor, ...legacyRequest } = JSON.parse(String(init?.body)) as RemoteRequest;
    return answerAtOnce(input, { ...init, body: JSON.stringify(legacyRequest) });
  };
  try {
    const state = await refreshPage();
    expect(state.transcript).toMatchObject({ reset: true, rows: host.core.messages() });
  } finally {
    answerPageRequest = answerAtOnce;
  }
});

test.each(["wrong base", "truncated JSON"])("the phone requests a full reset after %s", async (failure) => {
  await refreshPage();
  const { conversation, main, store: database } = host.core;
  const messageId = database.addMessage(conversation.id, main.id, { role: "assistant", content: "Recovered row" });
  const answerAtOnce = answerPageRequest;
  const requestedCursors: RemoteRequest["transcriptCursor"][] = [];
  answerPageRequest = async (input, init) => {
    const response = await answerAtOnce(input, init);
    const request = JSON.parse(String(init?.body)) as RemoteRequest;
    if (request.name !== "ready") return response;
    requestedCursors.push(request.transcriptCursor);
    if (requestedCursors.length !== 1) return response;
    if (failure === "truncated JSON") return new Response('{"result":');
    const { result: state } = await response.json() as { result: RemoteState };
    return Response.json({ result: { ...state, transcriptBaseRevision: -1 } });
  };
  try {
    const recovered = await refreshPage();
    expect(requestedCursors).toEqual([expect.objectContaining({ generation: expect.any(String) }), null]);
    expect(recovered.transcript).toMatchObject({ reset: true, rows: host.core.messages() });
    expect(recovered.transcript.rows.at(-1)?.id).toBe(messageId);
    expect(renderPage()).toContain("Recovered row");
  } finally {
    answerPageRequest = answerAtOnce;
  }
});

test("a disconnect preserves the last applied cursor and a new conversation receives a reset", async () => {
  const { conversation, main, store: database } = host.core;
  database.addMessage(conversation.id, main.id, { role: "assistant", content: "Previous session row" });
  const previous = await refreshPage() as RemoteState;
  expect(renderPage()).toContain("Previous session row");
  const answerAtOnce = answerPageRequest;
  answerPageRequest = async () => { throw new Error("Disconnected"); };
  try {
    await expect(refreshPage()).rejects.toThrow("Disconnected");
  } finally {
    answerPageRequest = answerAtOnce;
  }
  const resumed = await refreshPage() as RemoteState;
  expect(resumed.transcriptBaseRevision).toBe(previous.transcriptCursor?.revision);
  expect(resumed.transcript).toMatchObject({ reset: false, rows: [] });

  await host.handlers.sessionNew(undefined);
  const switched = await refreshPage() as RemoteState;
  expect(switched.snapshot.conversation.id).not.toBe(previous.snapshot.conversation.id);
  expect(switched.transcript.reset).toBe(true);
  expect(switched.transcriptCursor?.generation).not.toBe(previous.transcriptCursor?.generation);
  expect(renderPage()).not.toContain("Previous session row");
});

test("returning to the foreground refreshes immediately with the current cursor", async () => {
  const previous = await refreshPage() as RemoteState;
  const answerAtOnce = answerPageRequest;
  let sentRequest: RemoteRequest | undefined;
  answerPageRequest = (input, init) => {
    sentRequest = JSON.parse(String(init?.body));
    return answerAtOnce(input, init);
  };
  try {
    const pageDocument = page.document as { hidden: boolean };
    pageDocument.hidden = true;
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    pageDocument.hidden = false;
    visibilityEvents.dispatchEvent(new Event("visibilitychange"));
    expect(sentRequest).toMatchObject({
      name: "ready",
      transcriptCursor: previous.transcriptCursor,
    });
    await refreshPage();
  } finally {
    answerPageRequest = answerAtOnce;
  }
});

test("returning online refreshes the conversation before re-enabling actions, without repeating a command", async () => {
  await refreshPage();
  networkEvents.dispatchEvent(new Event("offline"));
  expect(renderPage()).toContain(t("remote.offline"));
  const before = requestedCommands().length;
  networkEvents.dispatchEvent(new Event("online"));
  expect(requestedCommands().slice(before)).toEqual(["ready"]);
  await refreshPage();
  expect(renderPage()).not.toContain(t("remote.offline"));
});

test("a proposed plan is shown on the phone and each proposal is decided only once", async () => {
  host.core.conversation.mode = "plan";
  host.core.planProposal = {
    id: "proposal-new",
    rootId: "another-folder",
    summary: "## Migrar o banco",
    recommendedMode: "goal",
    steps: [{ id: "step-1", title: "Copiar tabelas", status: "done", note: "Sem apagar a antiga" }],
    createdAt: new Date().toISOString(),
  };
  host.core.notify();
  await refreshPage();
  const markup = renderPage();
  expect(markup).toContain("<h4>Migrar o banco</h4>");
  expect(markup).toContain(t("remote.plan.recommendedGoal"));
  expect(markup).toContain("Sem apagar a antiga");
  expect(markup).toContain(t("remote.stepDone"));
  for (const decision of ["remote.plan.approveAuto", "remote.plan.approveGoal", "remote.plan.keepPlanning"] as const)
    expect(markup).toContain(t(decision));

  await expect(store.call("planDecision", { proposalId: "proposal-old", mode: "stay" })).rejects.toThrow();
  await expect(store.call("planDecision", { proposalId: "proposal-new", mode: "auto" })).rejects.toThrow();
  expect(host.core.planProposal?.id).toBe("proposal-new");
  await store.call("planDecision", { proposalId: "proposal-new", mode: "stay" });
  await until(() => !host.core.planProposal);
  await expect(store.call("planDecision", { proposalId: "proposal-new", mode: "auto" })).rejects.toThrow();
  expect(host.core.conversation.mode).toBe("plan");
  await refreshPage();
  expect(renderPage()).not.toContain(t("remote.plan.keepPlanning"));
  host.core.conversation.mode = "auto";
});

test("an agent question can be declined from the phone", () => {
  const markup = renderToStaticMarkup(
    createElement(PendingQuestion, {
      permission: { id: "ask", actorId: "main", title: "Pergunta", detail: "", questions: [{ question: "Qual banco?" }] },
      disabled: false,
    }),
  );
  expect(markup).toContain(t("remote.answer"));
  expect(markup).toContain(t("remote.deny"));
});

test("once the computer revokes the access the page says so and stops asking", async () => {
  answerPageRequest = async () => Response.json({ error: "revoked" }, { status: 401 });
  await expect(refreshPage()).rejects.toThrow("revoked");
  expect(renderPage()).toContain(t("remote.revoked"));
  const requestsWhenRevoked = requestedCommands().length;
  networkEvents.dispatchEvent(new Event("offline"));
  networkEvents.dispatchEvent(new Event("online"));
  expect(renderPage()).toContain(t("remote.revoked"));
  visibilityEvents.dispatchEvent(new Event("visibilitychange"));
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
  expect(markup).toMatch(/<th scope="col"><button[^>]*>Nome/);
  expect(markup).toContain(`aria-label="${t("rich.sortColumn", { column: "Nome" })}"`);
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
