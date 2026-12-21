import { OutcomeUnknownError } from "../../src/domain/types";
import { t } from "../../src/i18n/core";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, delimiter } from "node:path";
import { tmpdir } from "node:os";
import {
  ExecutorSetupError,
  readExecutorConfig,
} from "../src/host/execution/podman";
import { prepareLocalExecutor } from "../src/host/execution/automatic-executor";
import {
  inspectEnvironment,
  installEnvironment,
} from "../src/host/execution/environment";
import { connectEnvironmentAccount } from "../src/host/execution/environment-login";
import { dispatchJob } from "../src/host/execution/transport";
import { remoteServices, dispatchSshJob } from "../src/host/machines/executor";
import { workerProblem, remoteFailure } from "../src/host/machines/failure";
import { workerResponse } from "../src/host/machines/worker-response";

const limits = { cpu: 2, memoryMiB: 2048, diskGiB: 4 };
const job = {
  engine: "codex",
  prompt: "private",
  files: {},
  readOnly: true,
  limits: { ...limits, credentials: false, lan: false, internet: true },
};
const context = {
  ...job.limits,
  credentials: true,
  target: "ssh-build",
  engine: "codex",
  projectId: "demo",
  conversationId: "demo",
};
const image = "sha256:" + "a".repeat(64);

test("SSH worker sends only recognized setup problems back to the chat", () => {
  const message =
    "Execução isolada: credenciais negadas; o provedor recusou a chave";
  const response = workerProblem(new ExecutorSetupError(message + " private"));
  expect(response).toEqual({ error: true, setup: "provider" });
  const problem = remoteFailure(response);
  expect(problem).toBeInstanceOf(ExecutorSetupError);
  expect(problem.message).toBe(message);
  expect(workerProblem(new Error("private"))).toEqual({ error: true });
  expect(remoteFailure({ setup: "__proto__" }).message).not.toContain("__proto__");
});

test("a worker reply outside the contract reaches the host as an unknown outcome", async () => {
  const response = workerProblem(new OutcomeUnknownError("private"));
  expect(response).toEqual({ error: true, unknown: true });
  expect(remoteFailure(response)).toBeInstanceOf(OutcomeUnknownError);
  expect(remoteFailure(response).message).not.toContain("private");
  const overHttps = workerResponse(Response.json(response, { status: 502 }), 1024);
  await expect(overHttps).rejects.toBeInstanceOf(OutcomeUnknownError);
});

test("an unavailable target never runs locally", async () => {
  const root = await mkdtemp(join(tmpdir(), "codebun-missing-"));
  try {
    await expect(
      dispatchJob(context.target, job, new AbortController().signal, root),
    ).rejects.toThrow("máquina indisponível");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const simulatedWorker = `#!${process.execPath}
console.log("CODEBUN_SSH_READY");
const lines = console[Symbol.asyncIterator]();
await lines.next();
const request = JSON.parse((await lines.next()).value);
if (request.action === "login") {
  if (request.login.engine !== "claude" || request.login.image !== "${image}") process.exit(1);
  console.log(JSON.stringify({ready:true, platform:"linux"}));
  const decision = JSON.parse((await lines.next()).value);
  console.log(JSON.stringify({closed: decision.keep}));
  process.exit(0);
}
if (request.account) {
  if (request.apiKey || !request.account.startsWith("codebun-account-claude-") || request.job.engine !== "claude") process.exit(1);
  console.log(JSON.stringify({text:"isolated"}));
  process.exit(0);
}
if (request.job?.prompt || request.apiKey || request.job?.limits.credentials) process.exit(1);
if (request.action === "image" && !["codex","codex,claude"].includes(request.engines.join())) process.exit(1);
const reply = request.action === "execute" && request.job.healthCheck ? {text: "codebun-ready"}
  : request.action === "image" ? { image: "${image}" }
  : { status: "available", browser: false, platform: "linux", architecture: "x64",
      hasAccount: !!request.volume?.startsWith("codebun-account-claude-"),
      runtimes: ["krun"], hasImage: request.image === "${image}" || !!request.image?.startsWith("localhost/codebun-environment:") };
console.log(JSON.stringify(reply));
`;

test.skipIf(process.platform === "win32")(
  "SSH shares an environment and passes just the signed-in agent's remote volume to its jobs",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-ssh-environment-"));
    const machine = { target: context.target, directory, address: "build" };
    const originalPath = process.env.PATH;
    try {
      await writeFile(join(directory, "ssh"), simulatedWorker, { mode: 0o700 });
      process.env.PATH = directory + delimiter + originalPath;
      const { engine, ...settings } = context;
      const currentContext = () => settings;
      const engines = ["claude", engine];
      const installed = await installEnvironment(
        {
          currentContext,
          request: { context: settings, engines },
          limits,
        },
        directory,
        remoteServices(machine),
      );
      expect(installed.status).toBe("ready");
      expect((await readExecutorConfig(directory)).images).toEqual({
        codex: image,
        claude: image,
      });
      const connected = await connectEnvironmentAccount(
        { ...machine, currentContext, limits, workspaceId: "test" },
        {
          open: ({ command, title, kind }) => {
            expect(command.slice(0, 2)).toEqual(["ssh", "-tt"]);
            expect(command).toContain("StrictHostKeyChecking=yes");
            expect(command.at(-1)).toContain("codebun-login-");
            return {
              terminal: { id: "test", title, kind },
              exited: Promise.resolve(0),
            };
          },
        },
        { context: settings, revision: installed.revision!, engine: "claude" },
      );
      expect(connected.status).toBe("ready");
      const report = await inspectEnvironment(
        limits,
        directory,
        remoteServices(machine, "probe"),
      );
      expect(report).toMatchObject({
        status: "ready",
        installed: ["codex", "claude"],
        accounts: ["claude"],
        keys: [],
      });
      const authorized = {
        ...job,
        limits: { ...job.limits, credentials: true },
      };
      const signal = new AbortController().signal;
      expect(
        await dispatchSshJob(
          machine,
          { ...authorized, engine: "claude" },
          signal,
        ),
      ).toEqual({ text: "isolated" });
      await expect(dispatchSshJob(machine, authorized, signal)).rejects.toThrow(
        "credenciais negadas",
      );
      await expect(
        dispatchSshJob(machine, { ...authorized, engine: "opencode" }, signal),
      ).rejects.toThrow("nenhuma imagem");
    } finally {
      process.env.PATH = originalPath;
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(process.platform === "win32")(
  "SSH setup checks the remote image and keeps a separate vault per destination",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "codebun-ssh-setup-"));
    const machine = { target: context.target, directory, address: "build" };
    const originalPath = process.env.PATH;
    const secrets = new Map<string, string>();
    try {
      await writeFile(join(directory, "ssh"), simulatedWorker, { mode: 0o700 });
      process.env.PATH = directory + delimiter + originalPath;
      const services = remoteServices(machine);
      services.vault = {
        read: async (name) => secrets.get(name) ?? null,
        write: async (name, key) => {
          secrets.set(name, key);
        },
        remove: async (name) => secrets.delete(name),
      };
      const preparation = {
        currentContext: () => context,
        request: { context },
        limits,
      };
      const response = await prepareLocalExecutor(
        preparation,
        directory,
        services,
      );
      expect(response.status).toBe("apiKey");
      const request = {
        context,
        ticket: response.ticket,
        apiKey: "dedicated-key",
      };
      const changed = {
        ...preparation,
        request,
        currentContext: () => ({ ...context, target: "ssh-other" }),
      };
      await expect(
        prepareLocalExecutor(changed, directory, services),
      ).rejects.toThrow(t("execution.targetChanged"));
      expect(secrets.size).toBe(0);
      const completed = await prepareLocalExecutor(
        { ...preparation, request },
        directory,
        services,
      );
      expect(completed.status).toBe("ready");
      expect((await readExecutorConfig(directory)).images.codex).toBe(image);
      expect(
        await readFile(join(directory, "executor.json"), "utf8"),
      ).not.toContain(request.apiKey);
      expect(secrets.size).toBe(1);
      await expect(
        dispatchSshJob(machine, job, new AbortController().signal),
      ).rejects.toThrow("credenciais negadas");
    } finally {
      process.env.PATH = originalPath;
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
