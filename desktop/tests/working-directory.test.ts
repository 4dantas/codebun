import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { requestMachine } from "../src/host/machines/channel";
import { workInDirectory } from "../src/host/machines/working-directory";
import { dispatchRemoteJob } from "../src/host/execution/transport";

test.skipIf(process.platform === "win32")("direct work uses a fixed CLI and stdin inside the exact remote directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "codebun-direct-"));
  const originalPath = process.env.PATH;
  const directory = join(root, "project with spaces; echo");
  const request = {
    action: "workInDirectory" as const, directory, engine: "codex", prompt: "literal $(example)", readOnly: true,
  };
  const signal = new AbortController().signal;
  try {
    await mkdir(directory);
    await writeFile(join(root, "codex"), '#!/bin/sh\ncat > prompt.txt\nprintf "%s" "$*"\n', { mode: 0o700 });
    process.env.PATH = root + delimiter + originalPath;
    expect(Bun.which("codex", { PATH: process.env.PATH })).toBe(join(root, "codex"));
    const answer = await workInDirectory(request, signal);
    expect(answer.text).toContain("--sandbox read-only");
    await writeFile(join(root, "ssh"), '#!/bin/sh\nfor argument; do command="$argument"; done\nexec sh -c "$command"\n', { mode: 0o700 });
    expect(Bun.which("ssh", { PATH: process.env.PATH })).toBe(join(root, "ssh"));
    const reply = await requestMachine("test.invalid", { ...request, readOnly: false }, signal);
    expect(reply).toEqual({ text: expect.stringContaining("--sandbox danger-full-access") });
    expect(await readFile(join(directory, "prompt.txt"), "utf8")).toBe(request.prompt);
    await symlink(directory, join(root, "alias"));
    for (const path of ["/", ".", directory + "/..", join(root, "alias"), join(root, "missing")])
      expect(await workInDirectory({ ...request, directory: path }, signal)).toEqual({ problem: "directory" });
    expect(await workInDirectory({ ...request, engine: "sh" }, signal)).toEqual({ problem: "agent" });
  } finally {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("remote dispatch never runs a local or virtual container", async () => {
  const root = await mkdtemp(join(tmpdir(), "codebun-remotes-"));
  try {
    const directory = join(root, "machines", "virtual-id");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "connection.json"), JSON.stringify({ kind: "virtual", name: "sandbox" }));
    const limits = { cpu: 1, memoryMiB: 512, diskGiB: 1, credentials: false, lan: false, internet: false };
    const job = { engine: "codex", prompt: "", files: {}, readOnly: true, limits };
    for (const target of ["auto", "local", "virtual-id"])
      await expect(dispatchRemoteJob(target, job, new AbortController().signal, root)).rejects.toThrow("indisponível");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
