import { errorMessage, providerEngine, type EngineId } from "../../../../src/domain/types";
import type { LocalCoordinator as Coordinator } from "../../../../src/composition/local-coordinator";
import type { CommandInput } from "../../contracts/protocol";
import { requireEngine } from "../commands/host-commands";
import type { HostContextState } from "./host-context-state";

type Settings = CommandInput<"configure">;

interface PendingSettingsPorts {
  readonly state: HostContextState;
  core(): Coordinator;
  schedule(): void;
  guarded(operation: string, work: () => unknown): void;
  toast(kind: "error", text: string): void;
  openWorkspace(path: string, resume: "new"): Promise<void>;
  currentWorkspaceSource(): string;
}

export class PendingSettings {
  private isApplying = false;

  constructor(private readonly ports: PendingSettingsPorts) {}

  private get pending() {
    return this.ports.state.pendingSettings;
  }

  configure(core: Coordinator, requestedSettings: Settings) {
    if (requestedSettings.engine) requireEngine(requestedSettings.engine);
    const settings = this.mergeWithQueued(core, requestedSettings);
    this.ports.state.pendingSettings = { core, settings };
    this.ports.schedule();
    this.ports.guarded("configure", () => this.apply(core));
  }

  private mergeWithQueued(core: Coordinator, requestedSettings: Settings) {
    const queuedSettings = this.pending?.core === core ? this.pending.settings : {};
    const currentEngine =
      queuedSettings.engine ??
      core.switchTarget?.engine ??
      core.conversation.engine;
    const settings =
      requestedSettings.engine && requestedSettings.engine !== currentEngine
        ? {
            ...requestedSettings,
            mode: requestedSettings.mode ?? queuedSettings.mode,
          }
        : { ...queuedSettings, ...requestedSettings };
    if ("model" in requestedSettings && !("effort" in requestedSettings))
      delete settings.effort;
    if (settings.mode === undefined) delete settings.mode;
    return settings;
  }

  private async apply(core: Coordinator) {
    if (this.isApplying) return;
    this.isApplying = true;
    try {
      while (this.pending?.core === core) {
        if (core.switching) {
          await waitForEngineSwitch(core);
          continue;
        }
        const { settings } = this.pending;
        this.ports.state.pendingSettings = undefined;
        await this.applyOrReport(core, settings);
      }
    } finally {
      this.isApplying = false;
      this.ports.schedule();
      this.applyForOtherSession(core);
    }
  }

  private applyForOtherSession(core: Coordinator) {
    const stillPending = this.pending;
    if (stillPending && stillPending.core !== core)
      this.ports.guarded("configure", () => this.apply(stillPending.core));
  }

  private async applyOrReport(core: Coordinator, { engine, ...settings }: Settings) {
    try {
      if (engine && engine !== core.conversation.engine)
        await this.switchEngineWithSettings(core, engine, settings);
      else if (Object.keys(settings).length) await core.configure(settings);
    } catch (error) {
      if (this.pending?.core === core) this.ports.state.pendingSettings = undefined;
      const message = errorMessage(error);
      core.notice = message;
      core.notify();
      if (core === this.ports.core()) this.ports.toast("error", message);
    }
  }

  private async switchEngineWithSettings(
    core: Coordinator,
    engine: EngineId,
    settings: Omit<Settings, "engine">,
  ) {
    const { mode, ...remainingSettings } = settings;
    const target = doesAccountChangeRequireNewSession(core, engine)
      ? await this.openSessionForAccount(core, engine)
      : core;
    if (!target) return;
    await target.switch(engine, { mode });
    if (Object.keys(remainingSettings).length)
      await target.configure(remainingSettings);
  }

  private async openSessionForAccount(core: Coordinator, engine: EngineId) {
    const original = core.conversation;
    const refusal = core.refusal(engine);
    if (refusal) throw new Error(refusal);
    if (core !== this.ports.core()) return;
    await this.ports.openWorkspace(this.ports.currentWorkspaceSource(), "new");
    const opened = this.ports.core();
    if (opened.conversation.workspace.id === original.workspace.id && opened !== core) return opened;
  }
}

function doesAccountChangeRequireNewSession(core: Coordinator, engine: EngineId) {
  const original = core.conversation;
  return engine !== original.engine &&
    providerEngine(engine) === providerEngine(original.engine) &&
    core.store.transcript(original.id, 1).length > 0;
}

function waitForEngineSwitch(core: Coordinator) {
  return new Promise<void>((resolveSwitched) => {
    const resolveOnceSwitched = () => {
      if (core.switching) return;
      core.off("change", resolveOnceSwitched);
      resolveSwitched();
    };
    core.on("change", resolveOnceSwitched);
    resolveOnceSwitched();
  });
}
