import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, run } from "../src/adapters/process/process";

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("run collects both streams, the exit code and what it was given on stdin", async () => {
  const result = await run(["sh", "-c", 'read line; echo "out:$line"; echo err >&2; exit 3'], {
    input: "hello\n",
    env: { UNUSED: "1" },
  });
  expect(result).toMatchObject({ code: 3, stderr: "err\n", timedOut: false, truncated: false });
  expect(result.stdout.toString()).toBe("out:hello\n");
});

test.skipIf(process.platform === "win32")("a deadline kills the child and what it started", async () => {
  const started = Date.now();
  const result = await run(["sh", "-c", "sleep 30 & echo $!; wait"], { timeoutMs: 300 });
  expect(result.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(5000);
  const grandchildPid = Number(result.stdout.toString().trim());
  expect(grandchildPid).toBeGreaterThan(0);
  await Bun.sleep(50);
  expect(isProcessAlive(grandchildPid)).toBe(false);
});

test("an abort stops the child and rejects with the reason", async () => {
  const controller = new AbortController();
  const pending = run(["sleep", "30"], { signal: controller.signal, timeoutMs: Infinity });
  setTimeout(() => controller.abort(new Error("stop")), 100);
  await expect(pending).rejects.toThrow("stop");
});

test("output past the cap is dropped from the end or the start, and said so", async () => {
  const printCommand = ["sh", "-c", "printf 0123456789"];
  const head = await run(printCommand, { maxOutput: 4 });
  expect([head.stdout.toString(), head.truncated]).toEqual(["0123", true]);
  const tail = await run(printCommand, { maxOutput: 4, keep: "tail" });
  expect([tail.stdout.toString(), tail.truncated]).toEqual(["6789", true]);
  const outputChunks: string[] = [];
  await run(printCommand, { maxOutput: 0, onOutput: (_, text) => outputChunks.push(text) });
  expect(outputChunks.join("")).toBe("0123456789");
});

test("git answers as bytes and throws with git's own message", async () => {
  const repo = await mkdtemp(join(tmpdir(), "codebun-process-"));
  try {
    await git(repo, ["init", "-q"]);
    expect((await git(repo, ["rev-parse", "--is-inside-work-tree"])).toString().trim()).toBe("true");
    await expect(git(repo, ["rev-parse", "--verify", "HEAD"])).rejects.toThrow(/^Git rev-parse: /);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
