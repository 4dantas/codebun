import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { checkSsh, machineProblem } from "../src/host/machines/probe";

const localTransport = `#!/bin/sh
for argument; do command="$argument"; done
printf 'Welcome to the test server\\n'
exec sh -c "$command"
`;

async function testConnection(client: string) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-ssh-test-"));
  const originalPath = process.env.PATH;
  try {
    const executable = join(directory, "ssh");
    await writeFile(executable, client, { mode: 0o700 });
    process.env.PATH = directory + delimiter + originalPath;
    expect(Bun.which("ssh", { PATH: process.env.PATH })).toBe(executable);
    return await checkSsh("test.invalid").catch(machineProblem);
  } finally {
    process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
}

const unixTest = test.skipIf(process.platform === "win32");

unixTest(
  "a login banner does not interfere with the bundled Bun worker",
  async () => {
    expect(await testConnection(localTransport)).toMatchObject({
      status: "connected",
    });
  },
);

unixTest(
  "early SSH exits keep the original diagnosis without exposing stderr",
  async () => {
    const failures = [
      [255, "Host key verification failed.", "untrusted"],
      [255, "Permission denied", "denied"],
      [255, "Connection timed out", "timedOut"],
      [255, "Connection refused", "refused"],
      [255, "Could not resolve hostname", "unknownHost"],
      [255, "No route to host", "offline"],
      [127, "bun: command not found", "bunMissing"],
      [1, "NameTooLong", "workerFailed"],
    ] as const;
    for (const [exitCode, diagnostic, status] of failures) {
      const client = `#!/bin/sh\necho "private ${diagnostic}" >&2\nexit ${exitCode}\n`;
      expect(await testConnection(client)).toEqual({ status });
    }
  },
);

unixTest(
  "an invalid probe reply after startup reports a worker failure",
  async () => {
    for (const reply of ['{"error":true}', "{}", "not json"]) {
      const client = `#!/bin/sh
printf 'CODEBUN_SSH_READY\\n'
read -r bundle
read -r request
echo '${reply}'
`;
      expect(await testConnection(client)).toEqual({ status: "workerFailed" });
    }
  },
);
