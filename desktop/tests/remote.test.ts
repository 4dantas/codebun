import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteConnection, privateAddress } from "../src/host/services/remote";
import {
  remoteCall,
  type RemoteDispatchContext,
} from "../src/host/commands/remote-dispatch";
import type { RemoteRequest } from "../src/contracts/remote";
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
  expect(
    (await fixture.api({ ...request, name: "terminalWrite" })).status,
  ).toBe(403);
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
test("the phone can only open projects saved and not archived on the computer", async () => {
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
  for (const path of ["/etc", "/work/saved/..", "/work/archived", ""])
    await expect(openProject(path)).rejects.toThrow();
  await openProject("/work/saved");
  expect(opened).toEqual(["/work/saved"]);
});
