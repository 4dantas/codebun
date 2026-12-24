import { readFile } from "node:fs/promises";
import { join } from "node:path";

export class ScopeMemory {
  private previous = new Map<string, number>();

  constructor(private root = "/sys/fs/cgroup") {}

  async sample(procDirectory: string, roots: number[]) {
    const counts = new Map<number, number>();
    const current = new Map<string, number>();
    await Promise.all(roots.map(async (pid) => {
      const cgroups = await readFile(join(procDirectory, String(pid), "cgroup"), "utf8").catch(() => "");
      const scope = cgroups.match(/^0::(\/.*\/codebun-agent-[\w-]+\.scope)$/m)?.[1];
      if (!scope || scope.includes("..")) return;
      const events = await readFile(join(this.root, scope, "memory.events"), "utf8").catch(() => "");
      const count = events.match(/^oom_kill (\d+)$/m)?.[1];
      if (current.has(scope)) return;
      if (count === undefined) {
        const previous = this.previous.get(scope);
        if (previous !== undefined) current.set(scope, previous);
        return;
      }
      current.set(scope, Number(count));
      counts.set(pid, Math.max(0, Number(count) - (this.previous.get(scope) ?? 0)));
    }));
    this.previous = current;
    return counts;
  }
}
