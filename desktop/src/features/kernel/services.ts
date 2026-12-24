import { resolveGitHubChoice, spaceGitHubChoice } from "../../../../src/application/github-accounts";
import { githubApiEnvironment, githubGitEnvironment } from "../../../../src/adapters/github/account";
import {
  realpathSync,
  watch as watchFiles,
  type FSWatcher,
} from "node:fs";
import { realpath, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { PipedSubprocess } from "bun";
import { t } from "../../../../src/i18n/core";
import type { Preferences } from "../../../../src/ports/persistence";
import { killProcessGroup } from "../../../../src/adapters/process/process";
import { trashEntry } from "../../../../src/adapters/workspace/trash";
import { activeRoot } from "../../../../src/domain/workspace";
import type { Events, Locale } from "../../contracts/protocol";
import type {
  BackgroundWork,
  HostContext,
  Service,
  SessionReader,
} from "../api/host";
import type { HostFeature } from "../registry.host";
import { createProcessOperations } from "./process-operations";

import { runReportingErrors } from "../../host/composition/run-reporting-errors";

interface FeaturePreferences extends Preferences {
  readonly path: string;
  comparePreference(
    key: string,
    expected: string | undefined,
    value: string,
    related: Readonly<Record<string, string>>,
    enabledKey: string,
  ): boolean;
}

export interface ServiceHost {
  report(operation: string, error: unknown): void;
  session(): SessionReader;
  preferences(): FeaturePreferences;
  work: BackgroundWork;
  recordGitRefresh?: HostContext["recordGitRefresh"];
  metrics: HostContext["metrics"];
  rtkSavings(path: string): ReturnType<HostContext["rtkSavings"]>;
  readOnlyTurn: HostContext["readOnlyTurn"];
  worktreeTasks: HostContext["worktreeTasks"];
  inside(path: string): string;
  emit<K extends keyof Events>(name: K, payload: Events[K]): void;
  toast(kind: "info" | "error", text: string): void;
  locale(): Locale;
}

interface FeatureSlot {
  plugin: HostFeature;
  session: SessionReader;
  preferences: FeaturePreferences;
  closed: boolean;
  abort: AbortController;
  disposing?: boolean;
  service?: Promise<Service>;
  timer?: ReturnType<typeof setTimeout>;
  activeLeases: number;
  disposers: Set<() => void>;
  children: Set<PipedSubprocess>;
}

const maxOutputLength = 1 << 20;
const coalesceMs = 100;

export class FeatureServices {
  idleMs = 5 * 60_000;
  private slots = new Map<string, FeatureSlot>();
  private pendingDrops = new Set<Promise<void>>();
  private watcher?: FSWatcher;
  private preferenceTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private registry: HostFeature[],
    private host: ServiceHost,
  ) {}

  map(): Record<string, boolean> {
    return Object.fromEntries(
      this.registry.map(({ manifest }) => [
        manifest.id,
        this.host.preferences().preference(`feature:${manifest.id}`) !== "0",
      ]),
    );
  }

  listCatalogManifests() {
    return this.registry
      .map(({ manifest }) => manifest)
      .filter((manifest) => !manifest.isHiddenFromCatalog);
  }

  setEnabled(id: string, enabled: boolean) {
    this.requireFeature(id);
    this.host.preferences().setPreference(`feature:${id}`, enabled ? "1" : "0");
    if (!enabled) this.runReported(id, () => this.drop(id));
  }

  async call(id: string, name: string, input: unknown): Promise<unknown> {
    const plugin = this.requireFeature(id);
    if (!this.map()[id])
      throw new Error(
        t("plugins.featureOff", { name: this.displayName(plugin) }),
      );
    if (!plugin.service) throw this.unknownRequestError(id, name);
    const slot = this.slotFor(plugin);
    const service = await (slot.service ??= this.createService(slot)).catch(
      (error) => {
        if (!slot.closed) this.runReported(id, () => this.drop(id));
        throw error;
      },
    );
    this.assertEnabled(slot);
    const handler =
      Object.hasOwn(service.handlers, name) && service.handlers[name];
    if (typeof handler !== "function") throw this.unknownRequestError(id, name);
    this.restartIdleTimer(slot);
    try {
      return await handler(input);
    } finally {
      this.restartIdleTimer(slot);
    }
  }

  async drop(id: string) {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.closed = true;
    slot.abort.abort();
    this.slots.delete(id);
    if (!this.slots.size) {
      this.watcher?.close();
      this.watcher = undefined;
      clearTimeout(this.preferenceTimer);
      this.preferenceTimer = undefined;
    }
    clearTimeout(slot.timer);
    for (const dispose of [...slot.disposers]) this.runReported(id, dispose);
    for (const child of slot.children)
      this.runReported(id, () => killProcessGroup(child.pid));
    const closing = (async () => {
      const service = await slot.service?.catch(() => undefined);
      slot.disposing = true;
      let disposed: void | Promise<void>;
      try {
        disposed = service?.dispose?.();
      } finally {
        slot.disposing = false;
      }
      await disposed;
    })();
    this.pendingDrops.add(closing);
    try {
      await closing;
    } finally {
      this.pendingDrops.delete(closing);
    }
  }

  async reset() {
    const settled = await Promise.allSettled([
      ...[...this.slots.keys()].map((id) => this.drop(id)),
      ...this.pendingDrops,
    ]);
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private requireFeature(id: string) {
    const plugin = this.registry.find(
      (candidate) => candidate.manifest.id === id,
    );
    if (!plugin) throw this.unknownRequestError(id, "");
    return plugin;
  }

  private displayName = (plugin: HostFeature) =>
    plugin.manifest.name[this.host.locale()] ?? plugin.manifest.name.en;
  private unknownRequestError = (id: string, name: string) =>
    new Error(
      t("plugins.unknownRequest", { request: name ? `${id}.${name}` : id }),
    );

  private runReported(id: string, work: () => unknown) {
    runReportingErrors(work, (error) => this.host.report(`plugin ${id}`, error));
  }

  private slotFor(plugin: HostFeature): FeatureSlot {
    const id = plugin.manifest.id;
    let slot = this.slots.get(id);
    if (!slot) {
      slot = {
        plugin,
        session: this.host.session(),
        preferences: this.host.preferences(),
        closed: false,
        abort: new AbortController(),
        activeLeases: 0,
        disposers: new Set(),
        children: new Set(),
      };
      this.slots.set(id, slot);
      if (!this.watcher) {
        const path = slot.preferences.path;
        this.watcher = watchFiles(dirname(path), (_event, name) => {
          if (
            name &&
            ![basename(path), basename(path) + "-wal"].includes(String(name))
          )
            return;
          if (this.preferenceTimer) return;
          this.preferenceTimer = setTimeout(() => {
            this.preferenceTimer = undefined;
            for (const [id, current] of this.slots)
              this.runReported(id, () => this.isStillEnabled(current));
          }, coalesceMs);
        });
        this.watcher.on("error", () => {
          this.watcher?.close();
          this.watcher = undefined;
        });
      }
    }
    return slot;
  }

  private isStillEnabled(slot: FeatureSlot) {
    if (slot.closed) return false;
    if (
      slot.preferences.preference(
        `feature:${slot.plugin.manifest.id}`,
      ) !== "0"
    )
      return true;
    this.runReported(slot.plugin.manifest.id, () =>
      this.drop(slot.plugin.manifest.id),
    );
    return false;
  }

  private assertEnabled(slot: FeatureSlot) {
    if (!this.isStillEnabled(slot))
      throw new Error(
        t("plugins.featureOff", { name: this.displayName(slot.plugin) }),
      );
  }

  private restartIdleTimer(slot: FeatureSlot) {
    clearTimeout(slot.timer);
    if (this.slots.get(slot.plugin.manifest.id) !== slot) return;
    slot.timer = setTimeout(() => {
      if (
        !slot.activeLeases &&
        this.slots.get(slot.plugin.manifest.id) === slot
      )
        this.runReported(slot.plugin.manifest.id, () =>
          this.drop(slot.plugin.manifest.id),
        );
    }, this.idleMs);
  }

  private async createService(slot: FeatureSlot): Promise<Service> {
    const { default: createFeatureService } = await slot.plugin.service!();
    this.assertEnabled(slot);
    return await createFeatureService(this.hostContextFor(slot));
  }

  private hostContextFor(slot: FeatureSlot): HostContext {
    const { host } = this;
    const { id } = slot.plugin.manifest;
    const prefix = `feature:${id}:`;
    const session = () => {
      this.assertEnabled(slot);
      return slot.session;
    };
    const root = () => activeRoot(session().current().workspace).path;
    const preferenceStore = () => {
      this.assertEnabled(slot);
      return slot.preferences;
    };
    const resolveDirectory = (path = ".") =>
      host.inside(
        realpathSync(
          host.inside(isAbsolute(path) ? path : resolve(root(), path)),
        ),
      );
    const lease = (stop: () => void) => {
      this.assertEnabled(slot);
      slot.activeLeases++;
      const dispose = () => {
        if (!slot.disposers.delete(dispose)) return;
        slot.activeLeases--;
        stop();
        this.restartIdleTimer(slot);
      };
      slot.disposers.add(dispose);
      return dispose;
    };
    const callback = (work: () => unknown) =>
      this.runReported(id, () => {
        if (this.isStillEnabled(slot)) return work();
      });
    return {
      id,
      callback,
      enabled: () => this.isStillEnabled(slot),
      root,
      workspace: () => session().current().workspace,
      githubAccess: id === "git" ? (path) => {
        const workspace = session().current().workspace;
        const folder = workspace.folders.find((folder) => folder.path === path);
        const choice = folder
          ? resolveGitHubChoice(preferenceStore(), workspace.id, folder.id)
          : spaceGitHubChoice(preferenceStore(), workspace.id);
        return {
          isDisabled: choice.mode === "disabled",
          gitEnvironment: choice.mode === "account" ? githubGitEnvironment(choice) : {},
          apiEnvironment: choice.mode === "account" ? () => githubApiEnvironment(choice.login) : undefined,
        };
      } : undefined,
      locale: () => {
        this.assertEnabled(slot);
        return host.locale();
      },
      preference: (key) => preferenceStore().preference(prefix + key),
      setPreference: (key, value) =>
        preferenceStore().setPreference(prefix + key, String(value)),
      comparePreference: (key, expected, value, related = {}) => {
        if (!this.isStillEnabled(slot)) return false;
        return preferenceStore().comparePreference(
          prefix + key,
          expected,
          value,
          Object.fromEntries(
            Object.entries(related).map(([name, text]) => [
              prefix + name,
              text,
            ]),
          ),
          `feature:${id}`,
        );
      },
      readFile: async (path) => {
        const requested = host.inside(resolve(root(), path));
        try {
          const resolved = host.inside(await realpath(requested));
          this.assertEnabled(slot);
          if ((await stat(resolved)).size > maxOutputLength)
            throw new Error(t("plugins.fileTooLarge"));
          return await readFile(resolved, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return undefined;
          throw error;
        }
      },
      background: (input) => {
        this.assertEnabled(slot);
        return host.work.background({
          ...input,
          signal: input.signal
            ? AbortSignal.any([slot.abort.signal, input.signal])
            : slot.abort.signal,
        });
      },
      keepAlive: () => lease(() => {}),
      worktreeTasks: (path) => {
        this.assertEnabled(slot);
        return host.worktreeTasks(path);
      },
      recordGitRefresh: id === "git" ? (sample) => {
        if (this.isStillEnabled(slot)) host.recordGitRefresh?.(sample);
      } : undefined,
      metrics: (filter) => {
        this.assertEnabled(slot);
        return host.metrics(filter);
      },
      rtkSavings: () => host.rtkSavings(root()),
      trash: (path) => {
        this.assertEnabled(slot);
        return trashEntry(path);
      },
      readOnlyTurn: (prompt, instructions) => {
        this.assertEnabled(slot);
        return host.readOnlyTurn(prompt, instructions);
      },
      conversation: {
        current: () => session().current(),
        messages: (limit = 400) =>
          session().messages(Math.min(Math.max(limit, 1), 400)),
        tasks: () => session().tasks(),
        onChange: (listener) =>
          lease(
            session().onChange(() => {
              callback(listener);
            }),
          ),
      },
      emit: (name, payload) => {
        if (!slot.disposing) this.assertEnabled(slot);
        host.emit("plugin", { id, name, payload });
      },
      toast: (kind, text) => {
        this.assertEnabled(slot);
        host.toast(kind, text);
      },
      ...createProcessOperations({
        slot,
        maxOutputLength,
        root,
        resolveDirectory,
        assertEnabled: () => this.assertEnabled(slot),
        callback,
        runReported: (work) => this.runReported(id, work),
      }),
      hold: () => lease(() => {}),
      watch: (path, listener) => {
        const folder = resolveDirectory(path);
        let changedPaths = new Set<string>();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const watcher = watchFiles(
          folder,
          { recursive: true },
          (_event, name) => {
            if (!name) return;
            changedPaths.add(String(name));
            clearTimeout(timer);
            timer = setTimeout(
              () =>
                callback(() => {
                  const paths = [...changedPaths];
                  changedPaths = new Set();
                  return listener(paths);
                }),
              coalesceMs,
            );
          },
        );
        const stop = lease(() => {
          clearTimeout(timer);
          watcher.close();
        });
        watcher.on("error", stop);
        return stop;
      },
    };
  }
}
