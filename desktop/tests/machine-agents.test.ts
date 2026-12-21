import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseAgentsToPrepare,
  inspectMachineAgents,
  installMachineAgents,
  isAgentCurrent,
  type InventoryServices,
} from "../src/host/machines/agent-inventory";
import { machineAgentCommands, remoteLoginCommand } from "../src/host/commands/machine-agent-commands";
import {
  forgetAgentInventory,
  readAgentInventory,
  recordAgentInventory,
} from "../src/host/machines/agent-inventory-records";
import type { MachineRequest } from "../src/host/machines/requests";
import { chooseInstallCommand, inspectAgents, installAgent, installRtk } from "../src/host/machines/ssh-agents-worker";
import type { InstallationStage } from "../../src/domain/execution-settings";

const temporaryDirectories: string[] = [];
const unix = process.platform === "win32" ? test.skip : test;
const FAKE_AGENT = { engine: "claude", binary: "codebun-fake-agent" };

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function createProgramDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-agents-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeProgram(directory: string, name: string, script: string) {
  const path = join(directory, name);
  await writeFile(path, "#!/bin/sh\n" + script + "\n");
  await chmod(path, 0o755);
}

const writeFakeAgent = (directory: string, script: string) =>
  writeProgram(directory, FAKE_AGENT.binary, script);

const FAKE_RTK =
  'if [ "$1" = --version ]; then echo "rtk 1.2.0"; exit 0; fi\n' +
  'if [ "$1" = rewrite ]; then exit 0; fi\n' +
  'if [ "$1" = init ]; then echo "$@" >> "$HOME/init.log"; mkdir -p "$HOME/.claude"; ' +
  `echo '{"hooks":{"PreToolUse":[{"hooks":[{"command":"rtk hook claude"}]}]}}' > "$HOME/.claude/settings.json"; fi`;

function answerWith(replies: Record<string, unknown>) {
  const requests: MachineRequest[] = [];
  const services: InventoryServices = {
    request: async (_address, request) => {
      requests.push(request);
      const key = request.action === "installAgent" ? "install:" + request.agent.engine : request.action;
      if (!(key in replies)) throw new Error("unexpected request " + key);
      const reply = replies[key];
      if (reply instanceof Error) throw reply;
      return reply;
    },
    readPublishedVersion: async (engine) => {
      if (engine === "codex") throw new Error("registry offline");
      return engine === "claude" ? "2.5.0" : "1.0.0";
    },
  };
  return { requests, services };
}

unix("the worker reports which agents the machine has and their versions", async () => {
  const directory = await createProgramDirectory();
  await writeFakeAgent(directory, "echo '2.1.7 (Fake Agent)'");
  const inventory = await inspectAgents(
    [FAKE_AGENT, { engine: "codex", binary: "codebun-absent-agent" }],
    directory,
  );
  expect(inventory).toEqual({
    hasNpm: false,
    rtk: { installed: false },
    agents: [
      { engine: "claude", installed: true, version: "2.1.7" },
      { engine: "codex", installed: false, version: undefined },
    ],
  });
});

unix("the worker installs a missing agent and updates one that is there", async () => {
  const directory = await createProgramDirectory();
  const path = directory + ":/usr/bin:/bin";
  const program = join(directory, FAKE_AGENT.binary);
  const versionFile = join(directory, "version");
  const install =
    `echo 1.0.0 > '${versionFile}'; ` +
    `printf '#!/bin/sh\\nif [ "$1" = update ]; then echo 1.1.0 > "${versionFile}"; fi\\ncat "${versionFile}"\\n' > '${program}'; ` +
    `chmod +x '${program}'`;
  const request = { action: "installAgent" as const, agent: FAKE_AGENT, install };
  expect(await installAgent(request, path)).toEqual({ installed: true, version: "1.0.0" });
  expect(await installAgent({ ...request, install: "exit 9" }, path)).toEqual({
    installed: true,
    version: "1.1.0",
    previousVersion: "1.0.0",
  });
});

unix("an update command that changes nothing falls back to the installer", async () => {
  const directory = await createProgramDirectory();
  const path = directory + ":/usr/bin:/bin";
  const program = join(directory, FAKE_AGENT.binary);
  await writeFakeAgent(directory, "echo 1.0.0");
  const reinstall = `printf '#!/bin/sh\necho 2.0.0\n' > '${program}'`;
  const request = { action: "installAgent" as const, agent: FAKE_AGENT };
  expect(await installAgent({ ...request, install: reinstall }, path)).toEqual({
    installed: true,
    version: "2.0.0",
    previousVersion: "1.0.0",
  });
  expect(await installAgent({ ...request, install: "true" }, path)).toEqual({
    installed: true,
    version: "2.0.0",
    previousVersion: "2.0.0",
  });
});

unix("an installation stops when the connection that asked for it goes away", async () => {
  const directory = await createProgramDirectory();
  const path = directory + ":/usr/bin:/bin";
  const disconnection = new AbortController();
  const request = { action: "installAgent" as const, agent: FAKE_AGENT, install: "sleep 30" };
  const installation = installAgent(request, path, disconnection.signal);
  setTimeout(() => disconnection.abort(), 50);
  const startedAt = Date.now();
  await expect(installation).rejects.toThrow();
  expect(Date.now() - startedAt).toBeLessThan(5_000);
});

unix("the worker tells a failed command from a program that never showed up", async () => {
  const directory = await createProgramDirectory();
  const path = directory + ":/usr/bin:/bin";
  const request = { action: "installAgent" as const, agent: FAKE_AGENT };
  expect(await installAgent({ ...request, install: "echo 'npm: not found' >&2; exit 127" }, path)).toEqual({
    problem: "command",
    detail: "npm: not found",
  });
  expect(await installAgent({ ...request, install: "true" }, path)).toEqual({ problem: "notFound" });
});

unix("an npm agent is installed by its official script when the machine has no npm", async () => {
  const directory = await createProgramDirectory();
  const commands = { install: "npm install -g example", installWithoutNpm: "curl -fsSL https://example.test/install.sh | sh" };
  expect(chooseInstallCommand(commands, directory)).toEqual(["sh", "-c", commands.installWithoutNpm]);
  expect(chooseInstallCommand({ install: commands.install }, directory)).toEqual(["sh", "-c", commands.install]);
  await writeProgram(directory, "npm", "exit 0");
  expect(chooseInstallCommand(commands, directory)).toEqual(["sh", "-c", commands.install]);
  const script = { install: "curl -fsSL https://example.test/a.sh | bash", installWithoutNpm: "never" };
  expect(chooseInstallCommand(script, directory)).toEqual(["sh", "-c", "never"]);
});

test("the inventory names what is installed and what is outdated", async () => {
  const { requests, services } = answerWith({
    agents: {
      hasNpm: false,
      agents: [
        { engine: "claude", installed: true, version: "2.1.0" },
        { engine: "codex", installed: false },
        { engine: "opencode", installed: true, version: "1.0.0" },
      ],
    },
  });
  expect(await inspectMachineAgents("root@example.test", services)).toEqual({
    status: "ready",
    readAt: expect.any(Number),
    agents: [
      { engine: "codex", installed: false },
      { engine: "claude", installed: true, version: "2.1.0", latest: "2.5.0", hasCheckedLatest: true },
      { engine: "opencode", installed: true, version: "1.0.0", hasCheckedLatest: true },
    ],
    rtk: { installed: false, pendingEngines: ["claude"] },
  });
  expect(requests).toEqual([
    {
      action: "agents",
      agents: [
        { engine: "codex", binary: "codex", configDirectory: ".codex", statusArgs: ["login", "status"] },
        { engine: "claude", binary: "claude", configDirectory: ".claude", statusArgs: ["auth", "status", "--json"] },
        { engine: "opencode", binary: "opencode", configDirectory: ".config/opencode" },
      ],
    },
  ]);
});

test("a version that could not be compared carries no update mark and keeps no failure on the card", async () => {
  const { services } = answerWith({
    agents: {
      hasNpm: true,
      agents: [
        { engine: "codex", installed: true, version: "0.9.0" },
        { engine: "claude", installed: true },
        { engine: "opencode", installed: false },
      ],
    },
  });
  const report = await inspectMachineAgents("root@example.test", services);
  expect(report.agents).toEqual([
    { engine: "codex", installed: true, version: "0.9.0" },
    { engine: "claude", installed: true },
    { engine: "opencode", installed: false },
  ]);
  expect(isAgentCurrent(report, "codex")).toBe(true);
  expect(isAgentCurrent(report, "opencode")).toBe(false);
  expect(isAgentCurrent(report)).toBe(true);
});

test("an inventory that leaves an agent out is a worker failure, not three missing agents", async () => {
  const incomplete = answerWith({ agents: { hasNpm: true, agents: [{ engine: "claude", installed: true }] } });
  expect(await inspectMachineAgents("root@example.test", incomplete.services)).toEqual({ status: "workerFailed" });
});

test("an unreadable inventory and a lost connection are reported, not thrown", async () => {
  expect(await inspectMachineAgents("root@example.test", answerWith({ agents: { agents: "?" } }).services)).toEqual({
    status: "workerFailed",
  });
  expect(
    await inspectMachineAgents("root@example.test", answerWith({ agents: new Error("closed") }).services),
  ).toEqual({ status: "offline" });
});

test("installing goes one agent at a time, shows each stage and ends with the new inventory", async () => {
  const { requests, services } = answerWith({
    "install:codex": { installed: true, version: "0.9.0" },
    "install:claude": { installed: true, version: "2.5.0" },
    agents: {
      hasNpm: true,
      agents: [
        { engine: "codex", installed: true, version: "0.9.0" },
        { engine: "claude", installed: true, version: "2.5.0" },
        { engine: "opencode", installed: false },
      ],
    },
  });
  const stages: InstallationStage[] = [];
  const report = await installMachineAgents(
    "root@example.test",
    { engines: ["claude", "codex", "cursor"] },
    (stage) => stages.push(stage),
    services,
  );
  expect(stages).toEqual([
    { stage: "agent", engine: "codex" },
    { stage: "agent", engine: "claude" },
  ]);
  expect(requests.map((request) => request.action)).toEqual(["installAgent", "installAgent", "agents"]);
  expect(report.status).toBe("ready");
  expect(report.agents?.find((agent) => agent.engine === "opencode")).toEqual({ engine: "opencode", installed: false });
});

test("a failed installation stops there and says which agent and why", async () => {
  const { requests, services } = answerWith({
    "install:codex": { problem: "command", detail: "npm: not found" },
    "install:claude": { installed: true },
  });
  expect(await installMachineAgents("root@example.test", { engines: ["codex", "claude"] }, () => {}, services)).toEqual({
    status: "installFailed",
    failedEngine: "codex",
    detail: "npm: not found",
  });
  expect(requests).toHaveLength(1);
  const missing = answerWith({ "install:claude": { problem: "notFound" } });
  expect(await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, missing.services)).toEqual({
    status: "agentNotFound",
    failedEngine: "claude",
  });
  const unchanged = answerWith({ "install:claude": { installed: true, version: "2.1.0", previousVersion: "2.1.0" } });
  expect(await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, unchanged.services)).toEqual({
    status: "updateUnchanged",
    failedEngine: "claude",
  });
  expect((await installMachineAgents("root@example.test", { engines: ["cursor"] }, () => {}, unchanged.services)).status).toBe("invalid");
  const contradictory = answerWith({ "install:claude": { installed: true, problem: "command" } });
  expect((await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, contradictory.services)).status).toBe(
    "installFailed",
  );
  const dropped = answerWith({ "install:claude": new Error("closed") });
  expect(await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, dropped.services)).toEqual({
    status: "offline",
    failedEngine: "claude",
  });
  const moved = answerWith({ "install:claude": { installed: true } });
  expect(
    await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, { ...moved.services, isSameMachine: () => false }),
  ).toEqual({ status: "invalid", failedEngine: "claude" });
  expect(moved.requests).toHaveLength(0);
  const slow = answerWith({ "install:claude": { problem: "timeout" } });
  expect((await installMachineAgents("root@example.test", { engines: ["claude"] }, () => {}, slow.services)).status).toBe(
    "installTimedOut",
  );
});

unix("the worker prints how each agent answers about its account and where RTK is active", async () => {
  const directory = await createProgramDirectory();
  await writeFakeAgent(directory, 'if [ "$1" = auth ]; then echo \'{"loggedIn":false}\'; exit 1; fi; echo 2.1.7');
  await writeProgram(directory, "rtk", FAKE_RTK);
  const agent = { ...FAKE_AGENT, configDirectory: ".claude", statusArgs: ["auth", "status"] };
  const path = directory + ":/usr/bin:/bin";
  expect(await inspectAgents([agent], path, directory)).toMatchObject({
    rtk: { installed: true, version: "1.2.0", configured: [] },
    agents: [
      {
        engine: "claude",
        installed: true,
        version: "2.1.7",
        signIn: { output: '{"loggedIn":false}\n', diagnostics: "", code: 1 },
      },
    ],
  });
});

unix("RTK already on the machine is switched on once for each installed agent that supports it", async () => {
  const directory = await createProgramDirectory();
  await writeFakeAgent(directory, "echo 2.1.7");
  await writeProgram(directory, "rtk", FAKE_RTK);
  const machine = { path: directory + ":/usr/bin:/bin", home: directory };
  const setups = [
    { engine: "claude", binary: FAKE_AGENT.binary, configDirectory: ".claude", initArgs: ["-g", "--auto-patch"] },
    { engine: "codex", binary: "codebun-absent-agent", configDirectory: ".codex", initArgs: ["-g", "--codex"] },
    { engine: "opencode", binary: FAKE_AGENT.binary, configDirectory: ".config/opencode", initArgs: [] },
  ];
  const request = { action: "installRtk" as const, setups };
  expect(await installRtk(request, machine)).toEqual({ installed: true, version: "1.2.0", configured: ["claude"], unconfigured: [] });
  expect(await installRtk(request, machine)).toEqual({ installed: true, version: "1.2.0", configured: ["claude"], unconfigured: [] });
  expect(await readFile(join(directory, "init.log"), "utf8")).toBe("init -g --auto-patch\n");
  const agent = { ...FAKE_AGENT, configDirectory: ".claude" };
  expect((await inspectAgents([agent], machine.path, directory)).rtk).toEqual({
    installed: true,
    version: "1.2.0",
    configured: ["claude"],
  });
});

const SIGNED_IN_CLAUDE = {
  output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "dev@example.test", subscriptionType: "max" }),
  diagnostics: "",
  code: 0,
};

function machineWithAccounts(rtk?: object) {
  return {
    hasNpm: true,
    ...(rtk ? { rtk } : {}),
    agents: [
      { engine: "codex", installed: true, signIn: { output: "", diagnostics: "Not logged in", code: 1 } },
      { engine: "claude", installed: true, signIn: SIGNED_IN_CLAUDE },
      { engine: "opencode", installed: false },
    ],
  };
}

test("the inventory says who is signed in, what this computer uses and where RTK is still off", async () => {
  const { services } = answerWith({
    agents: machineWithAccounts({ installed: true, version: "1.2.0", configured: ["claude"] }),
  });
  const report = await inspectMachineAgents("root@example.test", {
    ...services,
    readLocalUsage: async () => ({ engines: ["claude", "opencode"], usesRtk: true }),
  });
  expect(report).toEqual({
    status: "ready",
    readAt: expect.any(Number),
    agents: [
      { engine: "codex", installed: true, isSignedIn: false },
      { engine: "claude", installed: true, isConnectedHere: true, isSignedIn: true, account: "dev@example.test" },
      { engine: "opencode", installed: false, isConnectedHere: true },
    ],
    rtk: { installed: true, version: "1.2.0", isUsedHere: true, pendingEngines: ["codex"] },
  });
  expect(chooseAgentsToPrepare(report)).toEqual({ engines: ["opencode"], installsRtk: true });
});

test("preparing a machine installs only what this computer uses and the machine lacks", () => {
  const agents = [
    { engine: "codex", installed: false, isConnectedHere: true, requiresNpm: true },
    { engine: "claude", installed: true, isConnectedHere: true },
    { engine: "opencode", installed: false },
  ];
  expect(chooseAgentsToPrepare({ status: "ready", agents, rtk: { installed: false } })).toEqual({
    engines: [],
    installsRtk: false,
  });
  expect(chooseAgentsToPrepare({ status: "ready", agents, rtk: { installed: false, isUsedHere: true } })).toEqual({
    engines: [],
    installsRtk: true,
  });
  expect(chooseAgentsToPrepare({ status: "ready", agents, rtk: { installed: true, isUsedHere: true } })).toEqual({
    engines: [],
    installsRtk: false,
  });
  const lacksClaude = [{ engine: "claude", installed: false, isConnectedHere: true }];
  expect(
    chooseAgentsToPrepare({ status: "ready", agents: lacksClaude, rtk: { installed: true, isUsedHere: true } }),
  ).toEqual({ engines: ["claude"], installsRtk: true });
  expect(chooseAgentsToPrepare({ status: "ready", agents: lacksClaude, rtk: { installed: true } })).toEqual({
    engines: ["claude"],
    installsRtk: false,
  });
});

unix("an agent RTK could not be switched on for is reported, not counted as done", async () => {
  const directory = await createProgramDirectory();
  await writeFakeAgent(directory, "echo 2.1.7");
  await writeProgram(directory, "rtk", 'if [ "$1" = --version ]; then echo "rtk 1.2.0"; fi; if [ "$1" = init ]; then exit 1; fi');
  const setups = [{ engine: "claude", binary: FAKE_AGENT.binary, configDirectory: ".claude", initArgs: ["-g", "--auto-patch"] }];
  const machine = { path: directory + ":/usr/bin:/bin", home: directory };
  expect(await installRtk({ action: "installRtk", setups }, machine)).toEqual({
    installed: true,
    version: "1.2.0",
    configured: [],
    unconfigured: ["claude"],
  });
  const { services } = answerWith({ installRtk: { installed: true, unconfigured: ["claude"] } });
  expect(await installMachineAgents("root@example.test", { engines: [], installsRtk: true }, () => {}, services)).toEqual({
    status: "rtkFailed",
    failedEngine: "claude",
  });
});

test("a reading that started before the recorded one does not replace it", () => {
  const agents = [{ engine: "claude", installed: true }];
  recordAgentInventory("machine-under-test", { status: "ready", agents, readAt: 2_000 });
  recordAgentInventory("machine-under-test", { status: "ready", agents: [{ engine: "claude", installed: false }], readAt: 1_000 });
  expect(readAgentInventory("machine-under-test")).toEqual({ agents, checkedAt: 2_000 });
  recordAgentInventory("machine-under-test", { status: "offline" });
  expect(readAgentInventory("machine-under-test")?.checkedAt).toBe(2_000);
  forgetAgentInventory("machine-under-test");
  expect(readAgentInventory("machine-under-test")).toBeUndefined();
});

test("signing in on a machine uses the device code for Codex and refuses an agent that cannot run there", async () => {
  expect(remoteLoginCommand("codex")).toEndWith("exec codex login --device-auth");
  expect(remoteLoginCommand("claude")).toEndWith("exec claude auth login");
  const commands = machineAgentCommands({} as Parameters<typeof machineAgentCommands>[0]);
  expect(await commands.loginMachineAgent({ id: "machine-under-test", engine: "cursor; rm -rf ~" })).toEqual({
    status: "invalid",
  });
});

test("RTK is installed after the agents, as its own stage, and its failure is named", async () => {
  const { requests, services } = answerWith({
    "install:claude": { installed: true, version: "2.5.0" },
    installRtk: { installed: true, version: "1.2.0", configured: ["claude"] },
    agents: machineWithAccounts({ installed: true, version: "1.2.0", configured: ["claude", "codex"] }),
  });
  const stages: InstallationStage[] = [];
  const selection = { engines: ["claude"], installsRtk: true };
  const report = await installMachineAgents("root@example.test", selection, (stage) => stages.push(stage), services);
  expect(stages).toEqual([{ stage: "agent", engine: "claude" }, { stage: "rtk" }]);
  expect(requests.map((request) => request.action)).toEqual(["installAgent", "installRtk", "agents"]);
  expect(requests[1]).toEqual({
    action: "installRtk",
    setups: [
      { engine: "codex", binary: "codex", configDirectory: ".codex", initArgs: ["-g", "--codex"] },
      { engine: "claude", binary: "claude", configDirectory: ".claude", initArgs: ["-g", "--auto-patch"] },
    ],
  });
  expect(report.rtk).toEqual({ installed: true, version: "1.2.0" });
  const failing = answerWith({ installRtk: { problem: "download", detail: "release not found" } });
  expect(
    await installMachineAgents("root@example.test", { engines: [], installsRtk: true }, () => {}, failing.services),
  ).toEqual({ status: "rtkFailed", detail: "release not found" });
  expect((await installMachineAgents("root@example.test", { engines: [] }, () => {}, failing.services)).status).toBe("invalid");
});
