import {
  inspectLocalExecutor,
  saveLocalExecutor,
} from "../src/host/execution/local-executor";
import {
  dispatchJob,
  executionPath,
  serveJob,
} from "../src/host/execution/transport";
import { startBrowserWorker } from "../src/host/live/browser-worker";
import { listMachines } from "../src/host/execution/preferences";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/adapters/process/process";
import { OutcomeUnknownError } from "../../src/domain/types";
import type { ExecutionJob } from "../src/host/execution/job";
import { buildRunArguments, runIsolatedJob } from "../src/host/execution/podman";

const BASE_IMAGE = "docker.io/oven/bun:1.4.3";
const CONTAINER_TEST_TIMEOUT_MS = 120_000;
const testId = randomUUID().slice(0, 8);
const testImage = `localhost/codebun-execution-test:${testId}`;
const testSecret = `codebun-execution-test-${testId}`;
const canRunContainers =
  Bun.which("podman") !== null &&
  Bun.spawnSync(["podman", "image", "exists", BASE_IMAGE], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;

const fakeAgent = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const job = JSON.parse(await Bun.stdin.text());
const attempt = (action) => { try { action(); return true; } catch { return false; } };
if (job.prompt === "sleep") await Bun.sleep(600_000);
if (job.prompt === "crash") { console.error("falhou de propósito"); process.exit(3); }
if (job.prompt === "garbage") { console.log("isto não é JSON"); process.exit(0); }
if (job.prompt.startsWith("reply:")) { console.log(job.prompt.slice("reply:".length)); process.exit(0); }
const secretPath = "/run/secrets/engine-credentials";
const observed = {
  files: job.files,
  uid: process.getuid(),
  environment: Object.keys(process.env),
  wroteWork: attempt(() => writeFileSync("/work/note", "ok")),
  wroteRoot: attempt(() => writeFileSync("/note", "ok")),
  wroteTmp: attempt(() => writeFileSync("/tmp/note", "ok")),
  overflowedDisk: !attempt(() => writeFileSync("/work/big", Buffer.alloc(80 * 1024 * 1024))),
  reachedNetwork: await fetch("http://1.1.1.1", { signal: AbortSignal.timeout(3000) }).then(() => true, () => false),
  secret: existsSync(secretPath) ? readFileSync(secretPath, "utf8") : null,
};
console.log(JSON.stringify({ text: JSON.stringify(observed), patch: "diff --git a/a b/a\\n" }));
`;

const directories: string[] = [];

afterAll(async () => {
  await Promise.all(
    directories.map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function createDirectory(config?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-execution-"));
  directories.push(directory);
  if (config !== undefined)
    await writeFile(join(directory, "executor.json"), JSON.stringify(config));
  return directory;
}

function createJob(
  changes: Partial<ExecutionJob> = {},
  limits: Partial<ExecutionJob["limits"]> = {},
): ExecutionJob {
  return {
    engine: "codex",
    prompt: "inspect",
    readOnly: false,
    files: { "a.txt": Buffer.from("conteúdo").toString("base64") },
    limits: {
      cpu: 1,
      memoryMiB: 512,
      diskGiB: 0.0625,
      internet: false,
      lan: false,
      credentials: false,
      ...limits,
    },
    ...changes,
  };
}

async function runWith(
  config: unknown,
  job: ExecutionJob,
  signal = new AbortController().signal,
) {
  return runIsolatedJob(job, await createDirectory(config), signal);
}

describe("isolated execution policy", () => {
  const images = { codex: "localhost/codebun-absent:1" };

  test("unlimited resources keep the isolated workspace without container quotas", async () => {
    const config = { runtime: "crun" as const, images, secrets: {} };
    const options = { containerName: "test", signal: new AbortController().signal };
    const unlimited = { cpu: null, memoryMiB: null, diskGiB: null };
    const args = await buildRunArguments(createJob({}, unlimited), config, options);
    expect(args).toContain("--tmpfs=/work:rw,nosuid,nodev,mode=1777,size=0");
    expect(args).toContain("--read-only");
    expect(args).toContain("--network=none");
    expect(args.some((arg) => /^--(cpus|memory|memory-swap)=/.test(arg))).toBeFalse();
    const mixed = await buildRunArguments(createJob({}, { cpu: null }), config, options);
    expect(mixed.some((arg) => arg.startsWith("--cpus="))).toBeFalse();
    expect(mixed).toContain("--memory=512m");
    expect(mixed).toContain("--memory-swap=512m");
    expect(mixed).toContain("--tmpfs=/work:rw,nosuid,nodev,mode=1777,size=64m");
  });

  test.each([["krun", true], ["crun", false]] as const)("%s receives the virtualization device: %p", async (runtime, isPresent) => {
    const args = await buildRunArguments(createJob(), { runtime, images, secrets: {} }, {
      containerName: "test",
      signal: new AbortController().signal,
    });
    expect(args.includes("--device=/dev/kvm")).toBe(isPresent);
  });

  test("refuses to run without executor.json", async () => {
    await expect(runWith(undefined, createJob())).rejects.toThrow(
      "não configurada",
    );
  });

  test.each([
    [{ images, runtime: "runc" }, '"runtime"'],
    [{ images, "": true, invalid: false }, "chave desconhecida"],
    [{ images, privileged: true }, "chave desconhecida"],
    [{ images: { codex: "--privileged" } }, '"images"'],
    [{ images, internetNetwork: "host" }, '"internetNetwork"'],
    [{ images, lanNetwork: "bridge" }, '"lanNetwork"'],
    [{ images, fullNetwork: "container:abc" }, '"fullNetwork"'],
    [{ images, secrets: { codex: "a,type=env" } }, '"secrets"'],
  ])("rejects the unsafe configuration %j", async (config, reason) => {
    await expect(runWith(config, createJob())).rejects.toThrow(reason);
  });

  test("denies what the administrator did not allow", async () => {
    await expect(
      runWith({ images }, createJob({ engine: "constructor" })),
    ).rejects.toThrow("nenhuma imagem");
    await expect(
      runWith({ images }, createJob({}, { internet: true })),
    ).rejects.toThrow("internet negada");
    await expect(
      runWith(
        { images, internetNetwork: "egress" },
        createJob({}, { lan: true }),
      ),
    ).rejects.toThrow('"lanNetwork"');
    await expect(
      runWith(
        { images, lanNetwork: "office" },
        createJob({}, { internet: true, lan: true }),
      ),
    ).rejects.toThrow('"fullNetwork"');
    await expect(
      runWith({ images }, createJob({}, { credentials: true })),
    ).rejects.toThrow("credenciais negadas");
    await expect(
      runWith({ images }, createJob({}, { cpu: 0 })),
    ).rejects.toThrow("positivos");
  });
});

describe.skipIf(!canRunContainers)("isolated execution in Podman", () => {
  const config = {
    runtime: "crun",
    images: { codex: testImage },
    secrets: { codex: testSecret },
  };

  beforeAll(async () => {
    const context = await createDirectory();
    await writeFile(join(context, "agent.js"), fakeAgent);
    await writeFile(
      join(context, "Containerfile"),
      `FROM ${BASE_IMAGE}\nCOPY agent.js /agent.js\nENV LEAKED_FROM_IMAGE=1\nENTRYPOINT ["bun", "/agent.js"]\n`,
    );
    const built = await run(
      [
        "podman",
        "build",
        "--pull=never",
        "--layers=false",
        "--tag",
        testImage,
        context,
      ],
      {
        timeoutMs: CONTAINER_TEST_TIMEOUT_MS,
      },
    );
    expect(built.stderr).not.toContain("Error:");
    expect(built.code).toBe(0);
    const created = await run(["podman", "secret", "create", testSecret, "-"], {
      input: "segredo-falso",
    });
    expect(created.code).toBe(0);
  }, CONTAINER_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await run(["podman", "secret", "rm", testSecret]);
    await run(["podman", "rmi", testImage]);
  }, CONTAINER_TEST_TIMEOUT_MS);

  test(
    "a guided configuration starts the selected local image with the chosen secret",
    async () => {
      const directory = await createDirectory();
      const context = {
        projectId: "project",
        conversationId: "chat",
        engine: "codex",
        lan: false,
        internet: false,
        credentials: true,
      };
      const report = await inspectLocalExecutor(context, directory);
      expect(report.images).toContain(testImage);
      expect(report.secrets).toContain(testSecret);
      const choices = {
        runtime: "crun" as const,
        image: testImage,
        secret: testSecret,
      };
      await saveLocalExecutor(() => context, { context, choices }, directory);
      expect(await inspectLocalExecutor(context, directory)).toEqual({
        status: "ready",
      });
      const job = createJob({}, { credentials: true });
      const reply = await runIsolatedJob(
        job,
        directory,
        new AbortController().signal,
      );
      expect(JSON.parse(reply.text).secret).toBe("segredo-falso");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test.skipIf(!Bun.which("openssl") || !Bun.which("bash"))(
    "an authenticated worker runs the selected image and rejects an unauthenticated client",
    async () => {
      const root = await createDirectory();
      const pair = join(root, "pair");
      const directory = join(pair, "server");
      const client = join(root, "machines", "paired-test");
      const hostname = "127.0.0.1";
      const script = join(import.meta.dir, "../scripts/pair-browser.sh");
      expect((await run(["bash", script, hostname, "9443", pair])).code).toBe(
        0,
      );
      await cp(join(pair, "client"), client, { recursive: true });
      await writeFile(join(directory, "executor.json"), JSON.stringify(config));
      const server = startBrowserWorker(hostname, 0, directory);
      try {
        const address = `${hostname}:${server.port}`;
        await writeFile(join(client, "worker"), `wss://${address}`);
        expect(listMachines(root)).toEqual([
          { id: "paired-test", name: "paired-test" },
        ]);
        const job = createJob({}, { diskGiB: 1 });
        const signal = new AbortController().signal;
        const reply = await dispatchJob("paired-test", job, signal, root);
        expect(JSON.parse(reply.text).files).toEqual(job.files);
        const unlimited = createJob({}, { cpu: null, memoryMiB: null, diskGiB: null });
        const uncapped = await dispatchJob("paired-test", unlimited, signal, root);
        expect(JSON.parse(uncapped.text)).toMatchObject({
          wroteWork: true,
          wroteRoot: false,
          overflowedDisk: false,
        });
        await expect(
          dispatchJob("absent", job, signal, root),
        ).rejects.toThrow();
        await expect(
          fetch(`https://${address}${executionPath}`, {
            method: "POST",
            headers: { "X-CodeBun-Execution": "1" },
            body: JSON.stringify(job),
            tls: { ca: await readFile(join(client, "ca.pem")) },
          }),
        ).rejects.toThrow();
      } finally {
        await server.stop(true);
      }
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  async function listTestContainers() {
    const listed = await run([
      "podman",
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `ancestor=${testImage}`,
    ]);
    return listed.stdout.toString().trim();
  }

  test(
    "runs with a minimal environment, a bounded work directory and no network",
    async () => {
      const reply = await runWith(config, createJob());
      const observed = JSON.parse(reply.text);
      expect(reply.patch).toBe("diff --git a/a b/a\n");
      expect(observed).toMatchObject({
        files: createJob().files,
        uid: 65534,
        wroteWork: true,
        wroteRoot: false,
        wroteTmp: false,
        overflowedDisk: true,
        reachedNetwork: false,
        secret: null,
      });
      expect(observed.environment).not.toContain("LEAKED_FROM_IMAGE");
      expect(await listTestContainers()).toBe("");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test.skipIf(Bun.which("krun") !== null)(
    "uses krun by default and never falls back to crun",
    async () => {
      await expect(
        runWith({ images: config.images }, createJob()),
      ).rejects.toThrow("(krun,");
      expect(await listTestContainers()).toBe("");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test(
    "mounts the released secret and drops the patch of a read-only job",
    async () => {
      const reply = await runWith(
        config,
        createJob({ readOnly: true }, { credentials: true }),
      );
      expect(JSON.parse(reply.text).secret).toBe("segredo-falso");
      expect(reply.patch).toBeUndefined();
      await expect(
        runWith(config, createJob({ prompt: "crash" }, { credentials: true })),
      ).rejects.not.toThrow("falhou de propósito");
      const secret = await run([
        "podman",
        "secret",
        "inspect",
        "--format",
        "{{.ID}}",
        testSecret,
      ]);
      const prefix = secret.stdout.toString().trim().slice(0, 12);
      const wrongSecret = { ...config, secrets: { codex: prefix } };
      await expect(
        runWith(wrongSecret, createJob({}, { credentials: true })),
      ).rejects.toThrow("indisponível");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test(
    "reports a failing or malformed image and removes the container",
    async () => {
      await expect(
        runWith(config, createJob({ prompt: "crash" })),
      ).rejects.toThrow("falhou de propósito");
      await expect(
        runWith(config, createJob({ prompt: "garbage" })),
      ).rejects.toThrow("JSON válido");
      expect(await listTestContainers()).toBe("");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test(
    "a reply outside the contract leaves the outcome unknown, alone and through the worker",
    async () => {
      const directory = await createDirectory(config);
      const answer = (reply: string, readOnly = false) =>
        serveJob(
          new Request(`https://worker${executionPath}`, {
            method: "POST",
            headers: { "X-CodeBun-Execution": "1" },
            body: JSON.stringify(
              createJob({ prompt: `reply:${reply}`, readOnly }, { diskGiB: 1 }),
            ),
          }),
          directory,
        );
      const accepted = await answer('{"text":"ok","usage":{"inputTokens":3}}');
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({
        text: "ok",
        usage: { inputTokens: 3 },
      });
      const outsideContract: [string, boolean][] = [
        ['{"text":"ok","checks":{}}', false],
        ['{"text":"ok","checks":{}}', true],
        ['{"text":"ok","usage":"bad"}', false],
        ['{"text":"ok","patch":55}', false],
        ['{"text":1}', false],
        ["not JSON", false],
      ];
      for (const [reply, readOnly] of outsideContract) {
        const refused = await answer(reply, readOnly);
        expect([reply, refused.status, await refused.json()]).toEqual([
          reply,
          502,
          { error: true, unknown: true },
        ]);
      }
      const direct = runWith(config, createJob({ prompt: 'reply:{"text":1}' }));
      await expect(direct).rejects.toBeInstanceOf(OutcomeUnknownError);
      expect(await listTestContainers()).toBe("");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );

  test(
    "removes the running container on cancellation",
    async () => {
      const cancellation = new AbortController();
      const pending = runWith(
        config,
        createJob({ prompt: "sleep" }),
        cancellation.signal,
      );
      const rejection = pending.then(
        () => "concluído sem cancelamento",
        (error: Error) => error.message,
      );
      while ((await listTestContainers()) === "") await Bun.sleep(100);
      cancellation.abort(new Error("cancelado"));
      expect(await rejection).toBe("cancelado");
      expect(await listTestContainers()).toBe("");
    },
    CONTAINER_TEST_TIMEOUT_MS,
  );
});
