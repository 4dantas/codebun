import { expect, test, spyOn } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  listMachines,
  machineDirectory,
} from "../src/host/execution/preferences";
import { prepareSshCommand, sshArguments } from "../src/host/machines/channel";
import { PROFILE_FILE, sshAddress } from "../src/host/machines/profiles";
import {
  addMachine,
  archiveMachine,
  checkMachine,
} from "../src/host/machines/registry";
import { sshVault } from "../src/host/machines/ssh-password";

const password = " space $ ' ç ";
const address = "dev@build:2222";
const simulatedClient = `#!${process.execPath}
import { connect } from "node:net";
const [port, token] = process.env.CODEBUN_SSH_ASKPASS.split("/");
const secret = await new Promise((resolve, reject) => {
  let reply = "";
  const socket = connect(Number(port), "127.0.0.1", () => socket.write(token));
  socket.on("data", chunk => reply += chunk);
  socket.on("error", reject);
  socket.on("end", () => resolve(reply));
});
if (secret !== ${JSON.stringify(password + "\n")}) {
  console.error("Permission denied");
  process.exit(255);
}
console.log("CODEBUN_SSH_READY");
const lines = console[Symbol.asyncIterator]();
await lines.next();
const request = JSON.parse((await lines.next()).value);
if (request.action !== "probe") process.exit(1);
console.log(JSON.stringify({status:"available",platform:"linux",architecture:"x64",browser:false,runtimes:[],hasImage:false}));
`;

test("key authentication stays noninteractive and password login keeps the secret off argv and env", async () => {
  expect(sshArguments(address)).toContain("BatchMode=yes");
  const destination = { address, readPassword: async () => password };
  const { parameters, askpass } = await prepareSshCommand(destination, "start");
  try {
    expect(parameters[0]).toBe("-tt");
    expect(parameters).toContain("PreferredAuthentications=password");
    expect(parameters).toContain("NumberOfPasswordPrompts=1");
    expect(parameters).toContain("StrictHostKeyChecking=yes");
    expect(askpass?.environment.SSH_ASKPASS_REQUIRE).toBe("force");
    expect(JSON.stringify([parameters, askpass?.environment])).not.toContain(
      password,
    );
  } finally {
    askpass?.close();
  }
});

test("existing SSH profiles still use OpenSSH keys without reading a password", async () => {
  const root = await mkdtemp(join(tmpdir(), "codebun-ssh-profile-"));
  try {
    const directory = machineDirectory("old", root);
    await mkdir(directory, { recursive: true });
    const profile = { kind: "ssh" as const, name: "Existing", address };
    await writeFile(join(directory, PROFILE_FILE), JSON.stringify(profile));
    expect(sshAddress(directory)).toBe(address);
    expect(listMachines(root)).toEqual([{ id: "old", ...profile }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "SSH registration verifies first, reconnects from the vault and deletes the secret on archive",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "codebun-test-ssh-"));
    const path = process.env.PATH;
    const saved = new Map<string, string>();
    const write = spyOn(sshVault, "write").mockImplementation(
      async (name, password) => {
        saved.set(name, password);
      },
    );
    const read = spyOn(sshVault, "read").mockImplementation(
      async (name) => saved.get(name) ?? null,
    );
    const remove = spyOn(sshVault, "remove").mockImplementation(async (name) =>
      saved.delete(name),
    );
    try {
      await writeFile(join(root, "ssh"), simulatedClient, { mode: 0o700 });
      process.env.PATH = root + delimiter + path;
      expect(await addMachine({ address, password: "wrong" }, root)).toEqual({
        status: "denied",
      });
      expect(saved.size).toBe(0);
      write.mockRejectedValueOnce(new Error("locked"));
      expect(await addMachine({ address, password }, root)).toEqual({
        status: "vaultUnavailable",
      });
      expect(listMachines(root)).toEqual([]);
      const report = await addMachine({ address, password }, root);
      expect(report.status).toBe("connected");
      const machineId = report.id!;
      const directory = machineDirectory(machineId, root);
      const profile = await readFile(join(directory, PROFILE_FILE), "utf8");
      expect(JSON.parse(profile)).toEqual({
        kind: "ssh",
        address,
        name: address,
        authentication: "password",
      });
      expect(JSON.stringify([report, listMachines(root)])).not.toContain(
        password,
      );
      expect((await checkMachine(machineId, root)).status).toBe("connected");
      read.mockResolvedValueOnce(null);
      expect((await checkMachine(machineId, root)).status).toBe(
        "vaultUnavailable",
      );
      expect((await archiveMachine(machineId, () => false, root)).status).toBe(
        "archived",
      );
      expect(saved.size).toBe(0);
      expect(sshAddress(join(root, "disconnected", machineId))).toBeDefined();
    } finally {
      process.env.PATH = path;
      write.mockRestore();
      read.mockRestore();
      remove.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);
