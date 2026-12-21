import {
  afterEach,
  beforeEach,
  expect,
  spyOn,
  test,
  type Mock,
} from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listMachines } from "../src/host/execution/preferences";
import { addMachine, checkMachine } from "../src/host/machines/registry";
import * as runtimeArchive from "../src/host/machines/runtime-package";
import { connectSsh } from "../src/host/machines/ssh-setup";

const address = "dev@build";
const archive = Buffer.from("simulated runtime archive");

type Mode =
  | "bun"
  | "denied"
  | "untrusted"
  | "installFails"
  | "installSilent"
  | "installDenied"
  | "unsupported"
  | "unverified";

function simulatedClient(directory: string) {
  return `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const at = (name) => ${JSON.stringify(directory)} + "/" + name;
const mode = readFileSync(at("mode"), "utf8");
const command = process.argv.at(-1);
const isInstall = command.includes("echo CODEBUN_RUNTIME_INSTALLED");
appendFileSync(at("calls"), (isInstall ? "install" : "probe") + "\\n");
if (mode === "denied") {
  console.error("Permission denied (publickey).");
  process.exit(255);
}
if (mode === "untrusted") {
  console.error("Host key verification failed.");
  process.exit(255);
}
if (isInstall) {
  writeFileSync(at("received"), Buffer.from(await Bun.stdin.arrayBuffer()));
  if (mode === "installFails") {
    console.log("CODEBUN_RUNTIME_INSTALLED");
    process.exit(1);
  }
  if (mode === "installDenied") {
    console.error("Permission denied (publickey).");
    process.exit(255);
  }
  if (mode === "installSilent") process.exit(0);
  writeFileSync(at("installed"), "");
  console.log("CODEBUN_RUNTIME_INSTALLED");
  process.exit(0);
}
if (!existsSync(at("installed"))) {
  console.log(mode === "unsupported" ? "CODEBUN_RUNTIME Linux s390x default" : "CODEBUN_RUNTIME Linux x86_64 default");
  process.exit(127);
}
if (mode === "unverified") process.exit(1);
console.log("CODEBUN_SSH_READY");
const lines = console[Symbol.asyncIterator]();
await lines.next();
const request = JSON.parse((await lines.next()).value);
if (request.action !== "probe") process.exit(1);
console.log(JSON.stringify({status:"available",platform:"linux",architecture:"x64",browser:false,runtimes:[],hasImage:false}));
`;
}

let directory: string;
let root: string;
let path: string | undefined;
let download: Mock<typeof runtimeArchive.downloadRuntime>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codebun-test-ssh-setup-"));
  root = join(directory, "configuration");
  path = process.env.PATH;
  await writeFile(join(directory, "ssh"), simulatedClient(directory), {
    mode: 0o700,
  });
  await simulate("bun");
  process.env.PATH = directory;
  download = spyOn(runtimeArchive, "downloadRuntime").mockImplementation(
    async () => archive,
  );
  if (process.platform !== "win32")
    expect(Bun.which("ssh", { PATH: process.env.PATH })).toBe(
      join(directory, "ssh"),
    );
});

afterEach(async () => {
  download.mockRestore();
  process.env.PATH = path;
  await rm(directory, { recursive: true, force: true });
});

function simulate(mode: Mode) {
  return writeFile(join(directory, "mode"), mode);
}

async function takeCalls() {
  const log = join(directory, "calls");
  if (!existsSync(log)) return [];
  const calls = (await readFile(log, "utf8")).trim().split("\n");
  await rm(log);
  return calls;
}

test.skipIf(process.platform === "win32")(
  "a missing runtime is reported with its platform and nothing is installed without authorization",
  async () => {
    for (const connect of [
      () => connectSsh(address),
      () => connectSsh(address, false),
      () => connectSsh(address, JSON.parse('"true"')),
    ]) {
      await expect(connect()).rejects.toMatchObject({
        status: "bunMissing",
        runtime: "linux-x64-baseline",
      });
      expect(await takeCalls()).toEqual(["probe"]);
    }
    expect(await addMachine({ address }, root)).toEqual({
      status: "bunMissing",
    });
    expect(await takeCalls()).toEqual(["probe"]);
    expect(listMachines(root)).toEqual([]);
    expect(download).not.toHaveBeenCalled();
  },
);

test.skipIf(process.platform === "win32")(
  "authorization installs the detected runtime once, probes again and later reuses it",
  async () => {
    expect((await connectSsh(address, true)).status).toBe("connected");
    expect(await takeCalls()).toEqual(["probe", "install", "probe"]);
    expect(download.mock.calls).toEqual([["linux-x64-baseline"]]);
    expect(await readFile(join(directory, "received"))).toEqual(archive);

    expect((await connectSsh(address, true)).status).toBe("connected");
    expect(await takeCalls()).toEqual(["probe"]);
    expect(download).toHaveBeenCalledTimes(1);
  },
);

test.skipIf(process.platform === "win32")(
  "addMachine and checkMachine prepare the runtime only when asked",
  async () => {
    const added = await addMachine({ address, prepareRuntime: true }, root);
    expect(added.status).toBe("connected");
    expect(await takeCalls()).toEqual(["probe", "install", "probe"]);
    expect(listMachines(root)).toEqual([
      { id: added.id!, kind: "ssh", name: address, address },
    ]);

    expect((await checkMachine(added.id!, root, true)).status).toBe(
      "connected",
    );
    expect(await takeCalls()).toEqual(["probe"]);
    expect(download).toHaveBeenCalledTimes(1);

    await rm(join(directory, "installed"));
    expect((await checkMachine(added.id!, root)).status).toBe("bunMissing");
    expect(await takeCalls()).toEqual(["probe"]);
    expect(download).toHaveBeenCalledTimes(1);

    expect((await checkMachine(added.id!, root, true)).status).toBe(
      "connected",
    );
    expect(await takeCalls()).toEqual(["probe", "install", "probe"]);
    expect(download).toHaveBeenCalledTimes(2);
  },
);

test.skipIf(process.platform === "win32")(
  "a failed preparation does not register the machine",
  async () => {
    download.mockRejectedValueOnce(new Error("offline"));
    expect(await addMachine({ address, prepareRuntime: true }, root)).toEqual({
      status: "runtimeDownloadFailed",
    });
    expect(await takeCalls()).toEqual(["probe"]);

    for (const mode of ["installFails", "installSilent"] as const) {
      await simulate(mode);
      expect(await addMachine({ address, prepareRuntime: true }, root)).toEqual(
        { status: "runtimeInstallFailed" },
      );
      expect(await takeCalls()).toEqual(["probe", "install"]);
    }
    expect(listMachines(root)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "authentication and host key failures are neither retried nor followed by an install",
  async () => {
    for (const status of ["denied", "untrusted"] as const) {
      await simulate(status);
      expect(await addMachine({ address, prepareRuntime: true }, root)).toEqual(
        { status },
      );
      expect(await takeCalls()).toEqual(["probe"]);
    }
    expect(download).not.toHaveBeenCalled();
    expect(listMachines(root)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "unsupported systems, transfer errors and failed verification never save the machine",
  async () => {
    for (const [mode, status, calls] of [
      ["unsupported", "runtimeUnsupported", ["probe"]],
      ["installDenied", "denied", ["probe", "install"]],
      ["unverified", "workerFailed", ["probe", "install", "probe"]],
    ] as const) {
      await simulate(mode);
      expect(await addMachine({ address, prepareRuntime: true }, root)).toEqual(
        { status },
      );
      expect(await takeCalls()).toEqual([...calls]);
      expect(listMachines(root)).toEqual([]);
    }
    expect(download).toHaveBeenCalledTimes(2);
  },
);
