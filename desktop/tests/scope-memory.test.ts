import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScopeMemory } from "../src/host/services/scope-memory";

test("scope memory counts new OOM kills once and ignores unrelated cgroups", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scope-memory-"));
  const scope = "user.slice/codebun-agent-100-3.scope";
  const events = join(directory, scope, "memory.events");
  const memory = new ScopeMemory(directory);
  try {
    await mkdir(join(directory, scope), { recursive: true });
    for (const pid of [101, 102, 103]) {
      await mkdir(join(directory, String(pid)));
      await writeFile(join(directory, String(pid), "cgroup"), "0::/" + (pid === 103 ? "user.slice" : scope));
    }
    await writeFile(join(directory, "user.slice/memory.events"), "oom_kill 50\n");
    const read = () => memory.sample(directory, [101, 102, 103]);
    await writeFile(events, "oom 5\noom_kill 1\n");
    const initial = await read();
    expect(initial.has(103)).toBeFalse();
    expect([...initial.values()]).toEqual([1]);
    expect([...(await read()).values()]).toEqual([0]);
    await writeFile(events, "oom_kill 3\n");
    expect([...(await read()).values()]).toEqual([2]);
    await rm(events);
    expect((await read()).size).toBe(0);
    await writeFile(events, "oom_kill 4\n");
    expect([...(await read()).values()]).toEqual([1]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
