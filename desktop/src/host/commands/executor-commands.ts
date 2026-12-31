import { installInBackground } from "./installation-commands";
import { installSshEnvironment, inspectSshExecutor, prepareSshExecutor, resetSshExecutor } from "../machines/executor";
import { prepareCodexImage } from "../execution/codex-image";
import { backUpInvalidExecutor, prepareLocalExecutor } from "../execution/automatic-executor";
import { inspectEnvironment, installEnvironment, installLocalPodman } from "../execution/environment";
import { loginEnvironment } from "../execution/environment-login";
import { checkContext, inspectLocalExecutor, environmentContext, installationContext, localSetupContext, saveLocalExecutor, executorContext } from "../execution/local-executor";
import {
  localExecutorLimits,
  localExecutorDirectory,
  resolveVirtualDirectory,
  updateExecutionSettings,
} from "../execution/preferences";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
export { installInBackground } from "./installation-commands";
export { registryCommands } from "./registry-commands";

export function executorCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    ...executorInspectionCommands(context),
    ...executorInstallationCommands(context),
    ...executorPreparationCommands(context),
  } satisfies Partial<Handlers>;
}

function executorInspectionCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    setExecutionSettings: (request) => updateExecutionSettings(context.core, request),
    inspectLocalExecutor: (input) => inspectExecutor(context, input),
    backUpInvalidExecutor: async (request) => {
      const virtualDirectory = resolveVirtualDirectory(request.context.target);
      if (request.context.target && !virtualDirectory) {
        const report = await resetSshExecutor(context.core, request.context);
        context.core.notify();
        return report;
      }
      const current = () => localSetupContext(context.core, request.context);
      await backUpInvalidExecutor(current, request.context, virtualDirectory);
      context.core.notify();
      return inspectEnvironment(localExecutorLimits(context.core), virtualDirectory);
    },
  } satisfies Partial<Handlers>;
}

function inspectExecutor<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
  input: Parameters<Handlers["inspectLocalExecutor"]>[0],
) {
  const allowInactive = Boolean(input?.localSetup);
  if (input?.engine) {
    return inspectLocalExecutor(
      executorContext(context.core, input.engine, input.target, allowInactive),
      localExecutorDirectory(input.target),
    );
  }
  const virtualDirectory = resolveVirtualDirectory(input?.target);
  if (virtualDirectory) {
    environmentContext(context.core, input?.target, allowInactive);
    return inspectEnvironment(localExecutorLimits(context.core), virtualDirectory);
  }
  if (input?.target) {
    return inspectSshExecutor(context.core, input.target, allowInactive);
  }
  environmentContext(context.core, undefined, allowInactive);
  return inspectEnvironment(localExecutorLimits(context.core));
}

function executorInstallationCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    installLocalPodman: (request) => {
      checkContext(localSetupContext(context.core, request.context), request.context);
      const directory = localExecutorDirectory(request.context.target);
      const limits = localExecutorLimits(context.core);
      return installInBackground(context, request.context.target, {
        engines: [],
        first: { stage: "podman" },
        install: () => installLocalPodman(limits, directory),
        isComplete: ({ status }) => ["missing", "machine", "image", "ready"].includes(status),
      });
    },
    installEnvironment: (request) => {
      const core = context.core;
      const virtualDirectory = resolveVirtualDirectory(request.context.target);
      const isRemote = !!request.context.target && !virtualDirectory;
      if (!isRemote) checkContext(localSetupContext(core, request.context), request.context);
      return installInBackground(context, request.context.target, {
        engines: request.engines,
        first: { stage: "image" },
        install: (reportStage) =>
          isRemote
            ? installSshEnvironment(core, request, reportStage)
            : installEnvironment(
                {
                  request,
                  reportStage,
                  currentContext: installationContext(core.store.path, request.context),
                  limits: localExecutorLimits(core),
                },
                virtualDirectory,
              ),
        isComplete: ({ status }) => status === "ready",
      });
    },
    loginEnvironment: async (request) => {
      const report = await loginEnvironment(context.core, context.terminals, request);
      if (report.status === "ready") context.core.notify();
      return report;
    },
  } satisfies Partial<Handlers>;
}

function executorPreparationCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    prepareLocalExecutor: (request) =>
      request.context.target
        ? prepareSshExecutor(context.core, request)
        : prepareLocalExecutor({
            currentContext: () => executorContext(context.core, request.context.engine),
            limits: localExecutorLimits(context.core),
            request,
          }),
    prepareCodexImage: (input) =>
      prepareCodexImage(
        executorContext(
          context.core,
          input?.engine,
          input?.target,
          Boolean(input?.localSetup),
        ).engine,
      ),
    saveLocalExecutor: async (request) => {
      const directory = localExecutorDirectory(request.context.target);
      const allowInactive = request.context.localSetupFor !== undefined;
      const report = await saveLocalExecutor(
        () =>
          executorContext(
            context.core,
            request.context.engine,
            request.context.target,
            allowInactive,
          ),
        request,
        directory,
      );
      if (report.status === "ready") context.core.notify();
      return report;
    },
  } satisfies Partial<Handlers>;
}
