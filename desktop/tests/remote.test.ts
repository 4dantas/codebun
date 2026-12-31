import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteConnection, privateAddress } from "../src/host/services/remote";
import {
  remoteCall,
  type RemoteDispatchContext,
} from "../src/host/commands/remote-dispatch";
import {
  maxRemoteSessionTitleLength,
  remoteCommands,
  type RemoteRequest,
} from "../src/contracts/remote";
const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});
async function server() {
  const assets = await mkdtemp(join(tmpdir(), "cb-remote-"));
  cleanup.push(() => rm(assets, { recursive: true, force: true }));
  await Bun.write(join(assets, "remote.html"), "<html>Remote</html>");
  await Bun.write(join(assets, "assets/app.js"), "export default 1");
  const calls: RemoteRequest[] = [];
  const remote = new RemoteConnection({
    assets,
    addresses: () => [{ name: "fixture", address: "127.0.0.1" }],
    call: async (request) => {
      calls.push(request);
      return { accepted: true };
    },
  });
  cleanup.push(() => remote.stop());
  const remoteStatus = await remote.start("127.0.0.1");
  const url = new URL(remoteStatus.url!);
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const api = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url.origin}/api/remote`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { assets, remote, state: remoteStatus, url, token, api, calls };
}
test("only private IPv4 interfaces can be bound", async () => {
  for (const address of [
    "10.0.1.1",
    "172.16.2.1",
    "172.31.255.254",
    "192.168.1.1",
    "::ffff:127.0.0.1",
  ])
    expect(privateAddress(address)).toBe(true);
  for (const address of [
    "8.8.8.8",
    "172.32.0.1",
    "10.0.0.999",
    "::1",
    "attacker.test",
    "100.64.0.1",
  ])
    expect(privateAddress(address)).toBe(false);
  const fixture = await server();
  fixture.remote.stop();
  await expect(fixture.remote.start("8.8.8.8")).rejects.toThrow();
});
test("requires the QR token, rejects foreign origins and desktop-only commands, serves only bundled assets", async () => {
  const fixture = await server();
  const request = { name: "ready", requestId: "request-1234567890" };
  expect(
    (await fixture.api(request, { Authorization: "Bearer wrong" })).status,
  ).toBe(401);
  expect(
    (await fixture.api(request, { Origin: "https://attacker.test" })).status,
  ).toBe(403);
  for (const name of ["terminalWrite", "sessionDelete"])
    expect((await fixture.api({ ...request, name })).status).toBe(403);
  const authorized = await fixture.api(request);
  expect(authorized.status).toBe(200);
  expect(await authorized.json()).toEqual({ result: { accepted: true } });
  expect(fixture.calls).toHaveLength(1);
  const page = await fetch(`${fixture.url.origin}/remote.html`);
  expect(page.status).toBe(200);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(
    await (await fetch(`${fixture.url.origin}/assets/app.js`)).text(),
  ).toContain("export default");
  expect((await fetch(`${fixture.url.origin}/index.html`)).status).toBe(404);
  expect((await fetch(`${fixture.url.origin}/package.json`)).status).toBe(404);
  await symlink("/etc/passwd", join(fixture.assets, "assets/outside.js"));
  expect((await fetch(`${fixture.url.origin}/assets/outside.js`)).status).toBe(
    404,
  );
  expect(fixture.state.qr).toStartWith("data:image/svg+xml;base64,");
  expect(fixture.state.url).not.toContain("?token");
});
test("the pairing QR code has a square intrinsic size for high-density displays", async () => {
  const { state } = await server();
  const svg = Buffer.from(state.qr!.split(",")[1]!, "base64").toString();
  const width = Number(svg.match(/\bwidth="(\d+)"/)?.[1]);
  const height = Number(svg.match(/\bheight="(\d+)"/)?.[1]);
  const displaySize = 196;
  expect(width).toBeGreaterThanOrEqual(displaySize * 2);
  expect(height).toBe(width);
});
test("repeated requests are idempotent and closing rotates access on next activation", async () => {
  const fixture = await server();
  const request = {
    name: "submit",
    input: { text: "Build" },
    requestId: "request-1234567890",
  };
  const responses = await Promise.all([
    fixture.api(request),
    fixture.api(request),
  ]);
  expect(responses.every((response) => response.ok)).toBe(true);
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.remote.stop().enabled).toBe(false);
  const next = await fixture.remote.start("127.0.0.1");
  expect(next.url).not.toBe(fixture.state.url);
  const endpoint = new URL(next.url!).origin;
  expect(
    (
      await fetch(`${endpoint}/api/remote`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fixture.token}` },
        body: JSON.stringify(request),
      })
    ).status,
  ).toBe(401);
});
test("restarting during startup pairs with the new connection and shares its QR code", async () => {
  const { remote } = await server();
  remote.stop();
  const cancelled = remote.start("127.0.0.1");
  remote.stop();
  const restarted = remote.start("127.0.0.1");
  const concurrent = remote.start("127.0.0.1");
  await cancelled;
  const paired = await restarted;
  expect(paired.enabled).toBe(true);
  expect(paired.qr).toBeTruthy();
  expect(await concurrent).toEqual(paired);
});

test("closing remote access cancels commands still reading their body", async () => {
  const { remote, url, token, calls } = await server();
  const request = new Request(`${url.origin}/api/remote`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "submit", requestId: "request-1234567890" }),
  });
  const pending = remote.handle(request, "127.0.0.1");
  remote.stop();
  expect((await pending).status).toBe(401);
  expect(calls).toHaveLength(0);
});

test("foreign peers and rebinding hostnames are rejected before dispatch", async () => {
  const fixture = await server();
  expect(
    (
      await fixture.remote.handle(
        new Request(`${fixture.url.origin}/remote.html`),
        "8.8.8.8",
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await fixture.remote.handle(
        new Request("http://attacker.test/remote.html"),
        "127.0.0.1",
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await fixture.remote.handle(
        new Request(`${fixture.url.origin}/remote.html`, {
          headers: { Host: "attacker.test" },
        }),
        "127.0.0.1",
      )
    ).status,
  ).toBe(403);
  expect(fixture.calls).toHaveLength(0);
});
test("the phone can only open projects saved, not archived and still on disk", async () => {
  const opened: string[] = [];
  const context = {
    swapQueue: Promise.resolve(),
    core: {
      conversation: { id: "session", workspace: { activeRootId: "root" } },
    },
    locale: "en",
    stopping: false,
    swapsInProgress: 0,
    snapshot: () => ({
      projects: [
        { path: "/work/saved", archived: false },
        { path: "/work/archived", archived: true },
        { path: "/work/gone", archived: false, missing: true },
      ],
    }),
    handlers: {
      workspaceOpen: ({ path }: { path: string }) => {
        opened.push(path);
      },
    },
  } as unknown as RemoteDispatchContext;
  const openProject = (path: string) =>
    remoteCall(context, {
      name: "workspaceOpen",
      input: { path },
      conversationId: "session",
      rootId: "root",
    });
  for (const path of ["/etc", "/work/saved/..", "/work/archived", "/work/gone", ""])
    await expect(openProject(path)).rejects.toThrow();
  await openProject("/work/saved");
  expect(opened).toEqual(["/work/saved"]);
});

test("the phone opens only visible background sessions in their recorded scope", async () => {
  const opened: string[] = [];
  const context = {
    swapQueue: Promise.resolve(),
    core: {
      conversation: { id: "current", workspace: { id: "here", activeRootId: "root" } },
      store: {
        conversations: () => [],
        conversation: (id: string) => ({ workspace: { id: id === "moved" ? "other" : id === "chat" ? "machine" : "project" } }),
      },
    },
    locale: "en",
    snapshot: () => ({
      projects: [{ workspaceId: "project" }, { workspaceId: "gone", missing: true }, { workspaceId: "archived", archived: true }],
      background: [
        { id: "first", workspaceId: "project" },
        { id: "second", workspaceId: "project" },
        { id: "chat", workspaceId: "machine" },
        { id: "stale", workspaceId: "machine" },
        { id: "moved", workspaceId: "project" },
        { id: "missing", workspaceId: "gone" },
        { id: "hidden", workspaceId: "archived" },
      ],
    }),
    handlers: { sessionOpen: ({ id }: { id: string }) => opened.push(id) },
  } as unknown as RemoteDispatchContext;
  const openSession = (id: string) => remoteCall(context, {
    name: "sessionOpen", input: { id }, conversationId: "current", rootId: "root",
  });
  for (const id of ["unknown", "moved", "missing", "hidden", "stale"]) await expect(openSession(id)).rejects.toThrow();
  await openSession("second");
  await openSession("first");
  await openSession("chat");
  expect(opened).toEqual(["second", "first", "chat"]);
});

test("remote state omits desktop-only conversations, check output and terminal details", async () => {
  const checks = [{ command: "bun test", passed: true, output: "desktop-only output" }];
  const conversation = {
    id: "session", workspace: { activeRootId: "root" },
    goal: { objective: "desktop-only expanded objective", checks },
  };
  const snapshot = {
    conversation,
    goal: { objective: "Visible objective", checks },
    tasks: [{ id: "task", changeSet: { setupLog: "desktop-only setup", worktreeFinishLog: "desktop-only log" } }],
    permissions: [],
    sideConversation: { rows: [{ text: "desktop-only chat" }] },
    computerControl: { purpose: "desktop-only control" },
    loginRequests: [{ message: "desktop-only login" }],
    terminals: [{ cwd: "desktop-only directory" }],
  };
  const context = {
    swapQueue: Promise.resolve(),
    core: { conversation, messages: () => [] },
    snapshot: () => snapshot,
  } as unknown as RemoteDispatchContext;
  const remote = await remoteCall(context, { name: "ready" });
  expect(JSON.stringify(remote)).not.toContain("desktop-only");
  expect(remote).toMatchObject({
    snapshot: { goal: { objective: "Visible objective", checks: [{ command: "bun test", passed: true }] } },
  });
  expect(snapshot.goal.checks[0]?.output).toBe("desktop-only output");
  expect(snapshot.sideConversation.rows).toHaveLength(1);
});

test("the phone cannot see or answer a private secret request", async () => {
  const permissions = [{ id: "normal" }, { id: "private", kind: "secret" }];
  const answers: unknown[] = [];
  const context = {
    swapQueue: Promise.resolve(),
    core: {
      conversation: { id: "session", workspace: { activeRootId: "root" } },
      permissions,
      messages: () => [],
    },
    locale: "en",
    stopping: false,
    swapsInProgress: 0,
    snapshot: () => ({ permissions, autopilotScreens: [{ permission: { kind: "handover", detail: "code" } }] }),
    handlers: { answerPermission: (answer: unknown) => void answers.push(answer) },
  } as unknown as RemoteDispatchContext;
  const scope = { conversationId: "session", rootId: "root" };
  expect(await remoteCall(context, { ...scope, name: "ready" })).toMatchObject({
    snapshot: { permissions: [{ id: "normal" }], autopilotScreens: [] },
  });
  await expect(remoteCall(context, {
    ...scope,
    name: "answerPermission",
    input: { id: "private", answer: { allow: false } },
  })).rejects.toThrow();
  await expect(remoteCall(context, {
    ...scope,
    name: "answerPermission",
    input: { id: "normal", answer: { allow: true, secret: "test" } },
  })).rejects.toThrow();
  await expect(remoteCall(context, {
    ...scope,
    name: "answerPermission",
    input: { id: "normal", answer: { allow: true, notes: { Layout: 7 } } },
  })).rejects.toThrow();
  for (const malformed of [{ notes: ["wider"] }, { answers: ["Board"] }, { secretMode: "saved" }]) {
    await expect(remoteCall(context, {
      ...scope,
      name: "answerPermission",
      input: { id: "normal", answer: { allow: true, ...malformed } },
    })).rejects.toThrow();
  }
  expect(answers).toEqual([]);
  const noted = { id: "normal", answer: { allow: true, answers: { Layout: "Board" }, notes: { Layout: "Wider" } } };
  await remoteCall(context, { ...scope, name: "answerPermission", input: noted });
  expect(answers).toEqual([noted]);
});

test("the phone renames, stars, snoozes and archives a session only with checked values, and never deletes one", async () => {
  const changes: [string, unknown][] = [];
  const recordAs = (name: string) => (input: unknown) => void changes.push([name, input]);
  const context = {
    swapQueue: Promise.resolve(),
    core: { conversation: { id: "session", workspace: { activeRootId: "root" } } },
    locale: "en",
    stopping: false,
    swapsInProgress: 0,
    handlers: {
      sessionRename: recordAs("sessionRename"),
      setSessionStarred: recordAs("setSessionStarred"),
      sessionArchive: recordAs("sessionArchive"),
      sessionSnooze: recordAs("sessionSnooze"),
      sessionDelete: recordAs("sessionDelete"),
    },
  } as unknown as RemoteDispatchContext;
  const send = (name: string, input: unknown) =>
    remoteCall(context, {
      name: name as RemoteRequest["name"],
      input,
      conversationId: "session",
      rootId: "root",
    });
  const refused = [
    ["sessionRename", { id: "a", title: "x".repeat(maxRemoteSessionTitleLength + 1) }],
    ["sessionRename", { id: "a", title: "   " }],
    ["sessionRename", { id: "x".repeat(201), title: "Name" }],
    ["setSessionStarred", { id: "a", starred: "yes" }],
    ["sessionArchive", { id: "a" }],
    ["sessionSnooze", { id: "a", snoozed: true, duration: "year" }],
    ["sessionSnooze", { id: "a", snoozed: false, duration: "hour" }],
    ["sessionSnooze", { id: 7, snoozed: true }],
    ["sessionDelete", { id: "a" }],
  ] as const;
  for (const [name, input] of refused) await expect(send(name, input)).rejects.toThrow();
  expect(changes).toEqual([]);
  await send("sessionRename", { id: "a", title: "New name" });
  await send("setSessionStarred", { id: "a", starred: true });
  await send("sessionArchive", { id: "a", archived: false });
  await send("sessionSnooze", { id: "a", snoozed: true, duration: "tomorrow" });
  await send("sessionSnooze", { id: "a", snoozed: true });
  await send("sessionSnooze", { id: "a", snoozed: false });
  expect(changes).toEqual([
    ["sessionRename", { id: "a", title: "New name" }],
    ["setSessionStarred", { id: "a", starred: true }],
    ["sessionArchive", { id: "a", archived: false }],
    ["sessionSnooze", { id: "a", snoozed: true, duration: "tomorrow" }],
    ["sessionSnooze", { id: "a", snoozed: true }],
    ["sessionSnooze", { id: "a", snoozed: false }],
  ]);
  const allowed: readonly string[] = remoteCommands;
  expect(allowed).not.toContain("sessionDelete");
});
