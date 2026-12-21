import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionAddress } from "../src/host/machines/address";
import { addMachine, checkMachine } from "../src/host/machines/registry";
import {
  listMachines,
  machineDirectory,
} from "../src/host/execution/preferences";
import { startBrowserWorker } from "../src/host/live/browser-worker";
import {
  displayHeader,
  registerWorkerDisplay,
  serveDisplay,
} from "../src/host/execution/desktop-capture";
import { executionPath, serveJob } from "../src/host/execution/transport";
import { ExecutorSetupError } from "../src/host/execution/podman";
import { workerResponse } from "../src/host/machines/worker-response";

test("the worker accepts only one active job per display key and blocks browser requests", async () => {
  const key = crypto.randomUUID();
  expect(registerWorkerDisplay("invalid")).toBeUndefined();
  const session = registerWorkerDisplay(key);
  if (!session) throw new Error("Missing display");
  const request = (headers: Record<string, string>) =>
    new Request("https://worker/v1/display", { headers });
  try {
    expect(session.screen).not.toBe(key);
    expect(registerWorkerDisplay(key)).toBeUndefined();
    expect(
      (await serveDisplay(request({ [displayHeader]: session.screen }))).status,
    ).toBe(403);
    expect(
      (
        await serveDisplay(
          request({ [displayHeader]: key, Origin: "https://example.org" }),
        )
      ).status,
    ).toBe(403);
  } finally {
    session.close();
  }
  expect((await serveDisplay(request({ [displayHeader]: key }))).status).toBe(
    403,
  );
});

test("worker responses preserve structured setup failures before HTTP status", async () => {
  await expect(
    workerResponse(
      Response.json({ error: true, setup: "provider" }, { status: 502 }),
      1024,
    ),
  ).rejects.toThrow("credenciais negadas; o provedor recusou a chave");
  await expect(
    workerResponse(Response.json({ error: true }, { status: 502 }), 1024),
  ).rejects.toThrow("Remote operation failed");
  await expect(
    workerResponse(
      Response.json({ error: true, setup: "provider" }, { status: 200 }),
      1024,
    ),
  ).rejects.toBeInstanceOf(ExecutorSetupError);
  await expect(
    workerResponse(new Response(null, { status: 429 }), 1024),
  ).rejects.toThrow("HTTP 429");
  await expect(
    workerResponse(new Response("not json", { status: 403 }), 1024),
  ).rejects.toThrow("HTTP 403");
  await expect(
    workerResponse(new Response('{"text":"ok"}', { status: 500 }), 1024),
  ).rejects.toThrow("HTTP 500");
  await expect(
    workerResponse(Response.json({ text: "ok" }), 1024),
  ).resolves.toEqual({ text: "ok" });
  await expect(
    workerResponse(Response.json({ long: "x".repeat(20) }), 10),
  ).rejects.toThrow("too large");
});

test("the execution worker returns structured setup failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-worker-job-"));
  try {
    const body = JSON.stringify({
      engine: "codex",
      prompt: "check",
      readOnly: true,
      files: {},
      limits: {
        cpu: 1,
        memoryMiB: 512,
        diskGiB: 1,
        internet: false,
        lan: false,
        credentials: false,
      },
    });
    const request = (headers: Record<string, string> = {}) =>
      new Request(`https://worker${executionPath}`, {
        method: "POST",
        headers: { "X-CodeBun-Execution": "1", ...headers },
        body,
      });
    expect(
      (
        await serveJob(
          new Request(`https://worker${executionPath}`, { method: "GET" }),
          directory,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await serveJob(
          request({
            "X-CodeBun-Execution": "0",
            Origin: "https://example.org",
          }),
          directory,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await serveJob(request({ [displayHeader]: "not-a-uuid" }), directory)
      ).status,
    ).toBe(400);
    const failed = await serveJob(request(), directory);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: true, setup: "podman" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("remote setup accepts SSH links, saved aliases, and separate connection fields", () => {
  expect(connectionAddress({ address: " ssh://dev@build:2222/ " })).toBe(
    "dev@build:2222",
  );
  expect(
    connectionAddress({ address: "build", user: "dev", port: "2222" }),
  ).toBe("dev@build:2222");
  expect(connectionAddress({ address: "example", port: "", user: "" })).toBe(
    "example",
  );
  expect(connectionAddress({ address: "2001:db8::1", user: "dev" })).toBe(
    "dev@[2001:db8::1]",
  );
  for (const invalid of [
    { address: "dev@build", user: "other" },
    { address: "example:2222", port: "22" },
    { address: "example", port: "65536" },
    { address: "ssh://user:password@example" },
    { address: "ssh://example/path" },
    { address: "-oProxyCommand=bad" },
    { address: "example", user: "bad@user" },
    { address: "https://example" },
  ])
    expect(connectionAddress(invalid)).toBeUndefined();
});

const loopback = "127.0.0.1";

test.skipIf(!Bun.which("openssl") || !Bun.which("bash"))(
  "an imported connection folder registers a verified worker with private key files",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codebun-import-"));
    const pair = join(root, "pair");
    const script = join(import.meta.dir, "../scripts/pair-browser.sh");
    const command = Bun.spawnSync(["bash", script, loopback, "9443", pair]);
    expect(command.exitCode).toBe(0);
    const worker = startBrowserWorker(loopback, 0, join(pair, "server"));
    const endpoint = `wss://${loopback}:${worker.port}`;
    const client = join(pair, "client");
    await writeFile(join(client, "worker"), endpoint);
    try {
      expect(await addMachine({ client: join(pair, "server") }, root)).toEqual({
        status: "invalidClient",
      });
      expect(listMachines(root)).toEqual([]);
      const added = await addMachine({ client, name: "Demo" }, root);
      expect(added.status).toBe("connected");
      if (!added.id) throw new Error("Missing imported machine");
      expect(listMachines(root)).toEqual([
        { id: added.id, name: "Demo", address: endpoint, kind: "tls" },
      ]);
      expect((await checkMachine(added.id, root)).status).toBe("connected");
      const saved = machineDirectory(added.id, root);
      expect((await stat(join(saved, "key.pem"))).mode & 0o777).toBe(0o600);
    } finally {
      await worker.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);
