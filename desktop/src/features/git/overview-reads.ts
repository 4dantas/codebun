import { AsyncLocalStorage } from "node:async_hooks";
import type { HostContext } from "../api/host";
import type { Notices } from "./shared";

type View = "summary" | "status";
type CommandReply = ReturnType<HostContext["exec"]>;

interface Refresh {
  first: View;
  reads: Map<string, CommandReply>;
  started: number;
  shared: number;
  readers: number;
}

const overviewSubcommands = ["rev-parse", "rev-list", "status"];

function isOverviewQuery(command: string[]) {
  if (command[0] !== "git") return false;
  const index = command[1] === "-C" ? 3 : 1;
  const subcommand = command[index]!;
  if (subcommand !== "symbolic-ref") return overviewSubcommands.includes(subcommand);
  return command.slice(index + 1).join(" ") === "--quiet --short HEAD";
}

function joinRefresh(pending: Map<string, Refresh>, key: string, view: View): Refresh {
  const existing = pending.get(key);
  if (existing && existing.first !== view) {
    pending.delete(key);
    existing.readers++;
    return existing;
  }
  const refresh = { first: view, reads: new Map(), started: performance.now(), shared: 0, readers: 1 };
  pending.set(key, refresh);
  return refresh;
}

function recordRefresh(context: HostContext<Notices>, projectId: string, refresh: Refresh) {
  context.recordGitRefresh?.({
    kind: "git", projectId, commands: refresh.reads.size, shared: refresh.shared,
    durationMs: performance.now() - refresh.started,
  });
}

function shareRead(refresh: Refresh, command: string[], execute: () => CommandReply) {
  const key = JSON.stringify(command);
  const previous = refresh.reads.get(key);
  if (previous) {
    refresh.shared++;
    return previous;
  }
  const reply = execute();
  refresh.reads.set(key, reply);
  return reply;
}

export function createOverviewReads(context: HostContext<Notices>, gitEnvironment: () => Record<string, string> | undefined) {
  const pending = new Map<string, Refresh>();
  const current = new AsyncLocalStorage<Refresh>();

  async function observe<T>(folder: string, view: View, work: () => Promise<T>) {
    const projectId = context.workspace().folders.find((entry) => entry.path === folder)?.id;
    const key = JSON.stringify([folder, projectId, gitEnvironment()]);
    const refresh = joinRefresh(pending, key, view);
    try {
      return await current.run(refresh, work);
    } finally {
      if (pending.get(key) === refresh) pending.delete(key);
      if (--refresh.readers === 0 && projectId) recordRefresh(context, projectId, refresh);
    }
  }

  function read(command: string[], execute: () => CommandReply) {
    const refresh = current.getStore();
    if (!refresh || !isOverviewQuery(command)) return execute();
    return shareRead(refresh, command, execute);
  }

  return { observe, read, invalidate: () => pending.clear() };
}
