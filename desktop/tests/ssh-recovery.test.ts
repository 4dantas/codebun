import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import {
  requestMachine,
  prepareSshCommand,
} from "../src/host/machines/channel";
import { dispatchSshOperation } from "../src/host/machines/ssh-operation";
import { workerLine } from "../src/host/machines/worker-bundles";
import { OutcomeUnknownError } from "../../src/domain/types";
import { invalidateSshConnection } from "../src/host/machines/ssh-connections";

const unixTest = test.skipIf(process.platform === "win32");
const signal = new AbortController().signal;
const address = "demo.invalid";
const transport =
  '#!/bin/sh\nexport HOME="$(dirname "$0")"\nexport SSH_WRAPPER=$$\nfor argument; do command="$argument"; done\nexec sh -c "$command"\n';

async function withTransport(check: (directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "codebun-ssh-operation-"));
  const original = process.env.PATH;
  try {
    await writeFile(join(root, "ssh"), transport, { mode: 0o700 });
    process.env.PATH = root + delimiter + original;
    expect(Bun.which("ssh", { PATH: process.env.PATH })).toBe(
      join(root, "ssh"),
    );
    await check(root);
  } finally {
    process.env.PATH = original;
    await rm(root, { recursive: true, force: true });
  }
}

function directRequest(directory: string) {
  return {
    action: "workInDirectory" as const,
    receipt: crypto.randomUUID(),
    engine: "codex",
    readOnly: true,
    directory,
    prompt: "test",
  };
}

unixTest(
  "lost SSH after dispatch recovers a durable result and duplicate IDs never repeat the operation",
  async () => {
    await withTransport(async (directory) => {
      await writeFile(
        join(directory, "codex"),
        '#!/bin/sh\ncat >/dev/null\necho accepted >> calls\nkill -KILL "$SSH_WRAPPER"\nsleep 0.25\necho finished\n',
        { mode: 0o700 },
      );
      const request = directRequest(directory);
      expect(await dispatchSshOperation(address, request, signal)).toEqual({
        text: "finished",
      });
      expect(await requestMachine(address, request, signal)).toEqual({
        text: "finished",
      });
      expect(await readFile(join(directory, "calls"), "utf8")).toBe(
        "accepted\n",
      );
      const receipt = join(
        directory,
        ".cache/codebun/receipts",
        request.receipt,
      );
      expect((await stat(receipt)).mode & 0o777).toBe(0o600);
    });
  },
  15000,
);

unixTest(
  "connection errors before the request are distinct from an uncertain outcome without a receipt",
  async () => {
    await withTransport(async (directory) => {
      const client = join(directory, "ssh");
      await writeFile(
        client,
        '#!/bin/sh\necho "Permission denied" >&2\nexit 255\n',
      );
      const request = { ...directRequest(directory), receipt: undefined };
      await expect(
        dispatchSshOperation(address, request, signal),
      ).rejects.toMatchObject({ status: "denied", submitted: false });
      await writeFile(
        client,
        "#!/bin/sh\necho CODEBUN_SSH_READY\nread -r worker\nread -r request\nexit 255\n",
      );
      await expect(
        dispatchSshOperation(address, request, signal),
      ).rejects.toBeInstanceOf(OutcomeUnknownError);
    });
  },
);

unixTest(
  "worker selection keeps probes and directory tasks independent of the isolated executor",
  async () => {
    const [probe, directory, full] = await Promise.all([
      workerLine("probe"),
      workerLine("workInDirectory"),
      workerLine("execute"),
    ]);
    expect(probe.length).toBeLessThan(full.length / 2);
    expect(directory.length).toBeLessThan(full.length / 2);
    expect(workerLine("prepare")).toBe(workerLine("probe"));
  },
);

unixTest(
  "shared SSH sockets are private and change with the profile, credentials or archive",
  async () => {
    const profile = crypto.randomUUID();
    const readPassword = async () => "test";
    const destination = { address, profile, readPassword };
    const prepare = async (input: typeof destination) => {
      const { socket, askpass, parameters } = await prepareSshCommand(input);
      askpass?.close();
      expect(parameters).toContain("StrictHostKeyChecking=yes");
      expect(parameters).toContain("ControlMaster=auto");
      return socket!;
    };
    const first = await prepare(destination);
    expect((await stat(join(first, ".."))).mode & 0o777).toBe(0o700);
    expect(await prepare(destination)).toBe(first);
    expect(
      await prepare({ ...destination, profile: crypto.randomUUID() }),
    ).not.toBe(first);
    const rotated = await prepare({
      ...destination,
      readPassword: async () => "new",
    });
    expect(rotated).not.toBe(first);
    invalidateSshConnection(profile);
    expect(await prepare(destination)).not.toBe(first);
    expect((await prepareSshCommand(address)).parameters).toContain(
      "ControlPath=none",
    );
  },
);

unixTest(
  "recorded directory commands return exit status and bounded filtered diagnostics",
  async () => {
    await withTransport(async (directory) => {
      await writeFile(
        join(directory, "codex"),
        '#!/bin/sh\ncat >/dev/null\necho "token=do-not-publish" >&2\necho "build failed" >&2\nexit 19\n',
        { mode: 0o700 },
      );
      const reply = await dispatchSshOperation(
        address,
        directRequest(directory),
        signal,
      );
      expect(reply).toMatchObject({
        problem: "command",
        exitCode: 19,
        detail: "[redacted]\nbuild failed",
      });
    });
  },
);

unixTest(
  "explicit cancellation reaches a recorded job after disconnect",
  async () => {
    await withTransport(async (directory) => {
      await writeFile(
        join(directory, "codex"),
        "#!/bin/sh\ncat >/dev/null\necho ready > started\nsleep 4\necho unwanted > finished\n",
        { mode: 0o700 },
      );
      const request = directRequest(directory);
      const controller = new AbortController();
      const operation = dispatchSshOperation(
        address,
        request,
        controller.signal,
      ).catch((failure) => failure);
      for (
        let attempt = 0;
        attempt < 100 && !(await Bun.file(join(directory, "started")).exists());
        attempt++
      )
        await Bun.sleep(30);
      expect(await Bun.file(join(directory, "started")).exists()).toBeTrue();
      controller.abort();
      expect(await operation).toMatchObject({ name: "AbortError" });
      const marker = join(
        directory,
        ".cache/codebun/receipts",
        request.receipt + ".finished",
      );
      for (
        let attempt = 0;
        attempt < 70 && !(await Bun.file(marker).exists());
        attempt++
      )
        await Bun.sleep(30);
      expect(await Bun.file(marker).exists()).toBeTrue();
      expect(await Bun.file(join(directory, "finished")).exists()).toBeFalse();
    });
  },
  10000,
);

unixTest(
  "a cancellation without a remote confirmation leaves an unknown outcome",
  async () => {
    await withTransport(async (directory) => {
      const client = join(directory, "ssh");
      await writeFile(
        client,
        '#!/bin/sh\necho CODEBUN_SSH_READY\nread -r bundle\nread -r request\ncase "$request" in *cancel*) exit 255;; esac\ntouch "$(dirname "$0")/sent"\nsleep 5\n',
      );
      const controller = new AbortController();
      const operation = dispatchSshOperation(
        address,
        directRequest(directory),
        controller.signal,
      ).catch((failure) => failure);
      const sent = Bun.file(join(directory, "sent"));
      for (let attempt = 0; attempt < 100 && !(await sent.exists()); attempt++)
        await Bun.sleep(30);
      expect(await sent.exists()).toBeTrue();
      controller.abort();
      expect(await operation).toBeInstanceOf(OutcomeUnknownError);
    });
  },
  10000,
);

unixTest(
  "a client without multiplexing support falls back before sending any operation",
  async () => {
    await withTransport(async (directory) => {
      await writeFile(
        join(directory, "ssh"),
        '#!/bin/sh\ncase "$*" in *ControlMaster=auto*) echo "Bad configuration option: controlpersist" >&2; exit 255;; esac\n' +
          transport,
      );
      await writeFile(
        join(directory, "codex"),
        "#!/bin/sh\ncat >/dev/null\necho one >> calls\necho ok\n",
        { mode: 0o700 },
      );
      expect(
        await dispatchSshOperation(
          { address, profile: crypto.randomUUID() },
          directRequest(directory),
          signal,
        ),
      ).toEqual({ text: "ok" });
      expect(await readFile(join(directory, "calls"), "utf8")).toBe("one\n");
    });
  },
);
