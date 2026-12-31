import { isProcessAlive } from "../../../../src/adapters/storage/store";
import type { LocalCoordinator as Coordinator } from "../../../../src/composition/local-coordinator";
import type { HostContextState } from "../composition/host-context-state";
import { spacesKey } from "./project-spaces";
import { hasExpiredSnoozes } from "./session-projection";

interface SessionPollingPorts {
  readonly state: HostContextState;
  core(): Coordinator | undefined;
  areNotificationsEnabled(): boolean;
  schedule(): void;
}

export class SessionPolling {
  private polledSpaces?: string;

  constructor(private readonly ports: SessionPollingPorts) {}

  poll() {
    const { state } = this.ports;
    const core = this.ports.core();
    if (state.isStopping || !core || core.closing) return;
    state.ownership.sweepSessions(core.store);
    this.scheduleForLocalChanges(core);
    this.scheduleForForeignChanges(core);
  }

  private scheduleForLocalChanges(core: Coordinator) {
    const { state, schedule } = this.ports;
    const spaces = core.store.preference(spacesKey);
    if (this.polledSpaces !== spaces) {
      this.polledSpaces = spaces;
      schedule();
    }
    if (state.sentKeys.get("notificationsEnabled") !== this.ports.areNotificationsEnabled())
      schedule();
  }

  private scheduleForForeignChanges(core: Coordinator) {
    const { state } = this.ports;
    const revision = core.store.sessionsVersion(core.conversation.workspace.id);
    if (revision === state.polledForeignRevision) {
      if (!hasStaleStoredSessions(state)) return;
      state.storedSessions = undefined;
      state.sentSessionsFingerprint = "";
    }
    state.polledForeignRevision = revision;
    this.ports.schedule();
  }
}

function hasStaleStoredSessions({ storedSessions }: HostContextState) {
  return (
    hasExpiredSnoozes(storedSessions?.rows) ||
    !!storedSessions?.holders.some((pid) => !isProcessAlive(pid))
  );
}
