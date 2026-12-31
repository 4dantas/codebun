import type { PipedSubprocess } from "bun";
import type { Preferences, PreferenceUpdate } from "../../../../src/ports/persistence";
import type { Events, Locale } from "../../contracts/protocol";
import type {
  BackgroundWork,
  HostContext,
  Service,
  SessionReader,
} from "../api/host";
import type { HostFeature } from "../registry.host";

interface FeaturePreferences extends Preferences {
  readonly path: string;
  comparePreference(
    key: string,
    expected: string | undefined,
    value: string,
    preferenceUpdate: PreferenceUpdate,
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

export interface FeatureSlot {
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

export const coalesceMs = 100;
