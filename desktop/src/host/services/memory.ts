import { memoryT } from "../../../../src/i18n/memory";
import { Store } from "../../../../src/adapters/storage/store";
import type { Coordinator } from "../../../../src/application/coordinator";
import { existsSync } from "node:fs";
import {
  memoryStore,
  projectMemoryDirectory,
} from "../../../../src/adapters/memory/context";
import type { MemoryScope } from "../../../../src/domain/memory";
import { MemoryStore } from "../../../../src/adapters/memory/store";
import type { MemoryCommands } from "../../contracts/memory";

const jobsKey = "memory:dailyJobs";
const legacyPrefix = "feature:schedule";
const day = 86400_000;
const MAX_MEMORY_JOBS = 200;
interface Job {
  directory: string;
  next: number;
}
function jobs(core: Pick<Coordinator, "store">): Job[] {
  const value = JSON.parse(core.store.preference(jobsKey) || "[]");
  if (
    !Array.isArray(value) ||
    value.length > MAX_MEMORY_JOBS ||
    value.some(
      (job) =>
        !job || typeof job.directory !== "string" || !Number.isFinite(job.next),
    )
  )
    throw new Error(memoryT("invalid"));
  return value;
}
function knownMemoryDirectories(core: Pick<Coordinator, "store" | "conversation">) {
  const projectDirectories = core.store
    .workspaceFolderPaths()
    .map(projectMemoryDirectory)
    .filter((directory) => existsSync(directory));
  return [memoryStore(core, "user").directory, ...projectDirectories];
}
function withEveryDirectory(current: Job[], directories: string[], next: number) {
  const listed = new Set(current.map((job) => job.directory));
  const added = [...new Set(directories)]
    .filter((directory) => !listed.has(directory))
    .map((directory) => ({ directory, next }));
  return [...current, ...added].slice(0, MAX_MEMORY_JOBS);
}
function includeKnownDirectories(
  core: Pick<Coordinator, "store" | "conversation">,
  store: Store,
) {
  const directories = knownMemoryDirectories(core);
  store.db
    .transaction(() => {
      const current = jobs({ store });
      if (!current.length) return;
      store.setPreference(
        jobsKey,
        JSON.stringify(withEveryDirectory(current, directories, Date.now() + day)),
      );
    })
    .immediate();
}
export function nextMemoryMaintenance(core: Pick<Coordinator, "store">) {
  return jobs(core)
    .map((job) => job.next)
    .sort((a, b) => a - b)[0];
}
export function dropTasksLeftovers(store: Store) {
  const legacy = store.preference(`${legacyPrefix}:memoryJobs`);
  store.db
    .transaction(() => {
      if (legacy && !store.preference(jobsKey)) store.setPreference(jobsKey, legacy);
      store.deletePreferences(legacyPrefix);
    })
    .immediate();
}

export function memoryTimer(core: () => Coordinator | undefined) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let failedAt = 0;
  const wake = () => {
    clearTimeout(timer);
    const current = core();
    if (abort.signal.aborted || running || !current) return;
    let next: number | undefined;
    try {
      next = nextMemoryMaintenance(current);
    } catch (error) {
      console.error("Daily memory jobs are unreadable", error);
      return;
    }
    if (next === undefined) return;
    const delay = Math.max(next - Date.now(), failedAt + 300_000 - Date.now(), 0);
    timer = setTimeout(() => {
      const current = core();
      if (abort.signal.aborted || !current) return;
      running = maintainMemory(current, abort.signal)
        .catch((error) => {
          failedAt = Date.now();
          if (!abort.signal.aborted) console.error("Daily memory failed", error);
        })
        .finally(() => {
          running = undefined;
          wake();
        });
    }, Math.min(delay, 2 ** 31 - 1));
    timer.unref?.();
  };
  return {
    wake,
    async stop() {
      abort.abort();
      clearTimeout(timer);
      await running;
    },
  };
}

export async function maintainMemory(core: Coordinator, signal: AbortSignal) {
  const store = new Store(core.store.path);
  const preferences = { store };
  try {
    includeKnownDirectories(core, store);
    const due = jobs(preferences).filter((job) => job.next <= Date.now());
    for (const job of due) {
      signal.throwIfAborted();
      const claimed = store.db
        .transaction(() => {
          const current = jobs(preferences);
          const found = current.find(
            (current) =>
              current.directory === job.directory && current.next === job.next,
          );
          if (!found) return false;
          found.next = Date.now() + day;
          store.setPreference(jobsKey, JSON.stringify(current));
          return true;
        })
        .immediate();
      if (!claimed) continue;
      await new MemoryStore(job.directory).consolidate(
        (prompt) => core.proposeMemory(prompt, signal),
        () =>
          !signal.aborted &&
          jobs(preferences).some(
            (current) => current.directory === job.directory,
          ),
      );
    }
  } finally {
    store.close();
  }
}
export function memoryHandlers(
  core: () => Pick<Coordinator, "conversation"> & { store: Store },
  wakeMaintenance: () => void,
): {
  [K in keyof MemoryCommands]: (
    input: Parameters<MemoryCommands[K]>[0],
  ) => ReturnType<MemoryCommands[K]> | Promise<ReturnType<MemoryCommands[K]>>;
} {
  const state = (scope: MemoryScope) => {
    const current = core();
    const memory = memoryStore(current, scope);
    const dailyJobs = jobs(current);
    const job = dailyJobs.find((job) => job.directory === memory.directory);
    return {
      notes: memory.list().map((note) => ({
        ...note,
        sessionTitle: current.store.conversation(note.session)?.title,
      })),
      daily: dailyJobs.length > 0,
      next: job?.next ?? nextMemoryMaintenance(current),
      canUndo: memory.canUndo(),
    };
  };
  const unchanged = (memory: MemoryStore, id: string, revision?: string) => {
    if (memory.list().find((note) => note.id === id)?.updatedAt !== revision)
      throw new Error(memoryT("changed"));
  };
  return {
    memoryList: ({ scope }) => state(scope),
    memorySave: ({ scope, id, summary, body, revision }) => {
      const current = core();
      const memory = memoryStore(current, scope);
      if (id) unchanged(memory, id, revision);
      memory.remember(summary, body, current.conversation.id, { id, revision });
      return state(scope);
    },
    memoryForget: ({ scope, id, revision }) => {
      const memory = memoryStore(core(), scope);
      unchanged(memory, id, revision);
      memory.forget(id, revision);
      return state(scope);
    },
    memoryDaily: async ({ scope, enabled }) => {
      if (typeof enabled !== "boolean") throw new Error(memoryT("invalid"));
      const current = core();
      const directories = enabled
        ? [memoryStore(current, scope).directory, ...knownMemoryDirectories(current)]
        : [];
      current.store.db
        .transaction(() => {
          const enabledJobs = enabled
            ? withEveryDirectory(jobs(current), directories, Date.now() + day)
            : [];
          current.store.setPreference(jobsKey, JSON.stringify(enabledJobs));
        })
        .immediate();
      wakeMaintenance();
      return state(scope);
    },
    memoryUndo: ({ scope }) => {
      memoryStore(core(), scope).undo();
      return state(scope);
    },
  };
}
