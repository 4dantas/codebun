import { activeRoot } from "../../../../src/domain/workspace";
import { trashEntry } from "../../../../src/adapters/workspace/trash";
import type { HostContext } from "../api/host";
import { createProcessOperations } from "./process-operations";
import { createGitHubAccess, createPreferenceAccess } from "./feature-preferences";
import {
  type FileScope,
  maxOutputLength,
  readFeatureFile,
  resolveDirectoryIn,
  watchFeatureFolder,
} from "./feature-files";
import type { FeatureSlot, ServiceHost } from "./feature-slot";

export interface SlotControls {
  host: ServiceHost;
  slot: FeatureSlot;
  isStillEnabled: () => boolean;
  assertEnabled: () => void;
  restartIdleTimer: () => void;
  runReported: (work: () => unknown) => void;
}

function createLease({ slot, assertEnabled, restartIdleTimer }: SlotControls) {
  return (stop: () => void) => {
    assertEnabled();
    slot.activeLeases++;
    const dispose = () => {
      if (!slot.disposers.delete(dispose)) return;
      slot.activeLeases--;
      stop();
      restartIdleTimer();
    };
    slot.disposers.add(dispose);
    return dispose;
  };
}

function createScope(controls: SlotControls) {
  const { host, slot, assertEnabled } = controls;
  const session = () => {
    assertEnabled();
    return slot.session;
  };
  const preferenceStore = () => {
    assertEnabled();
    return slot.preferences;
  };
  const callback = (work: () => unknown) =>
    controls.runReported(() => {
      if (controls.isStillEnabled()) return work();
    });
  const files: FileScope = {
    inside: (path) => host.inside(path),
    root: () => activeRoot(session().current().workspace).path,
    assertEnabled,
    callback,
    lease: createLease(controls),
  };
  return { ...controls, session, preferenceStore, files };
}

type Scope = ReturnType<typeof createScope>;

function createConversation({ session, files }: Scope): HostContext["conversation"] {
  return {
    current: () => session().current(),
    messages: (limit = 400) =>
      session().messages(Math.min(Math.max(limit, 1), 400)),
    tasks: () => session().tasks(),
    onChange: (listener) =>
      files.lease(
        session().onChange(() => {
          files.callback(listener);
        }),
      ),
  };
}

function createHostRequests({ host, slot, assertEnabled, files }: Scope) {
  return {
    background: (input) => {
      assertEnabled();
      return host.work.background({
        ...input,
        signal: input.signal
          ? AbortSignal.any([slot.abort.signal, input.signal])
          : slot.abort.signal,
      });
    },
    worktreeTasks: (path) => {
      assertEnabled();
      return host.worktreeTasks(path);
    },
    metrics: (filter) => {
      assertEnabled();
      return host.metrics(filter);
    },
    rtkSavings: () => host.rtkSavings(files.root()),
    trash: (path) => {
      assertEnabled();
      return trashEntry(path);
    },
    readOnlyTurn: (prompt, instructions) => {
      assertEnabled();
      return host.readOnlyTurn(prompt, instructions);
    },
  } satisfies Partial<HostContext>;
}

function createNotifications({ host, slot, assertEnabled }: Scope) {
  const { id } = slot.plugin.manifest;
  return {
    emit: (name, payload) => {
      if (!slot.disposing) assertEnabled();
      host.emit("plugin", { id, name, payload });
    },
    toast: (kind, text) => {
      assertEnabled();
      host.toast(kind, text);
    },
  } satisfies Partial<HostContext>;
}

function createGitOnlyAccess({ host, slot, session, preferenceStore, isStillEnabled }: Scope) {
  if (slot.plugin.manifest.id !== "git")
    return { githubAccess: undefined, recordGitRefresh: undefined };
  return {
    githubAccess: createGitHubAccess(session, preferenceStore),
    recordGitRefresh: (sample) => {
      if (isStillEnabled()) host.recordGitRefresh?.(sample);
    },
  } satisfies Partial<HostContext>;
}

export function createHostContext(controls: SlotControls): HostContext {
  const scope = createScope(controls);
  const { host, slot, files, assertEnabled } = scope;
  const { id } = slot.plugin.manifest;
  return {
    id,
    callback: files.callback,
    enabled: controls.isStillEnabled,
    root: files.root,
    workspace: () => scope.session().current().workspace,
    locale: () => {
      assertEnabled();
      return host.locale();
    },
    ...createGitOnlyAccess(scope),
    ...createPreferenceAccess({
      id,
      preferenceStore: scope.preferenceStore,
      isEnabled: controls.isStillEnabled,
    }),
    readFile: (path) => readFeatureFile(files, path),
    ...createHostRequests(scope),
    keepAlive: () => files.lease(() => {}),
    conversation: createConversation(scope),
    ...createNotifications(scope),
    ...createProcessOperations({
      slot,
      maxOutputLength,
      root: files.root,
      resolveDirectory: (path) => resolveDirectoryIn(files, path),
      assertEnabled,
      callback: files.callback,
      runReported: controls.runReported,
    }),
    hold: () => files.lease(() => {}),
    watch: (path, listener) => watchFeatureFolder(files, path, listener),
  };
}
