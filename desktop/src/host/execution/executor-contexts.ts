import { isThisComputer } from "../../contracts/local-executor";
import type { EnvironmentContext, ExecutorContext } from "../../contracts/local-executor";
import { isEngine, providerEngine } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { executionPolicy, localExecutorDirectory } from "./preferences";
import { readExecutionSettings } from "../../../../src/application/execution-settings";
import { Store } from "../../../../src/adapters/storage/store";

export function environmentContext(
  core: DesktopSession,
  remoteOrNamedTarget?: string,
  localSetup = false,
): EnvironmentContext {
  const {
    cpu,
    memoryMiB,
    diskGiB,
    internet,
    lan,
    credentials,
    target,
    mode,
    remoteTargets,
  } = executionPolicy(core);
  const matchesTarget = remoteOrNamedTarget
    ? remoteTargets.includes(remoteOrNamedTarget) ||
      target === remoteOrNamedTarget
    : mode === "isolated" && isThisComputer(target);
  if (!localSetup && (mode === "standard" || !matchesTarget))
    throw new Error(t("execution.notSelected"));
  return {
    ...(remoteOrNamedTarget ? { target: remoteOrNamedTarget } : {}),
    ...(localSetup ? { localSetupFor: target } : {}),
    projectId: core.conversation.workspace.id,
    conversationId: core.conversation.id,
    cpu,
    memoryMiB,
    diskGiB,
    internet,
    lan,
    credentials,
  };
}

export function localSetupContext(
  core: DesktopSession,
  expected: EnvironmentContext,
) {
  localExecutorDirectory(expected.target);
  return environmentContext(
    core,
    expected.target,
    expected.localSetupFor !== undefined,
  );
}

export function executorContext(
  core: DesktopSession,
  engine: string = core.main.engine,
  target?: string,
  localSetup = false,
): ExecutorContext {
  localExecutorDirectory(target);
  if (!isEngine(engine)) throw new Error(t("execution.agentUnavailable"));
  const provider = providerEngine(engine);
  const available = [core.main.engine, ...core.availableEngines()];
  if (!available.some((candidate) => providerEngine(candidate) === provider))
    throw new Error(t("execution.agentUnavailable"));
  return {
    ...environmentContext(core, target, localSetup),
    engine: provider,
  };
}

export function installationContext(
  statePath: string,
  expected: EnvironmentContext,
) {
  const { projectId, conversationId } = expected;
  return (): EnvironmentContext => {
    const store = new Store(statePath);
    try {
      const { effective } = readExecutionSettings(
        store,
        projectId,
        conversationId,
        { machines: [] },
      );
      return { ...expected, internet: effective.internet };
    } finally {
      store.close();
    }
  };
}
