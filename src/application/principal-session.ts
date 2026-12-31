import { successionNote } from "./model-succession";
import type { Actor } from "./actor";
import type { GoalTurnsContext } from "./goal-turns";
import { screenToolsChanged } from "./screen-prompts";

export function hasChangedWorkspaceRoots(
  coordinator: GoalTurnsContext,
  principal: Actor,
) {
  const previous = principal.sessionRoots;
  if (!previous) return false;
  const available = coordinator.conversation.workspace.folders.filter(
    (folder) => folder.available,
  );
  return (
    available.length !== previous.length ||
    available.some((folder, index) => folder.path !== previous[index])
  );
}

function isSessionOutdated(
  coordinator: GoalTurnsContext,
  principal: Actor,
  successor: string | undefined,
) {
  if (!principal.session) return false;
  const hasNewSuccessor = !!successor && successor !== principal.attemptedSuccessor;
  if (hasNewSuccessor || screenToolsChanged(coordinator)) return true;
  if (principal.pendingMcpChanges?.size || principal.session.isExecutionCurrent?.() === false) return true;
  return hasChangedWorkspaceRoots(coordinator, principal);
}

export async function preparePrincipalSession(
  coordinator: GoalTurnsContext,
  principal: Actor,
) {
  const successor = coordinator.succeedingModel();
  if (isSessionOutdated(coordinator, principal, successor))
    await coordinator.closePrincipalSession(principal);
  if (!principal.session && !await openPrincipalSession(coordinator, principal, successor))
    return false;
  return principal.state !== "cancelling";
}

async function openPrincipalSession(
  coordinator: GoalTurnsContext,
  principal: Actor,
  successor: string | undefined,
) {
  principal.pendingMcpChanges = undefined;
  const requestedModel = coordinator.requestedModel();
  const openedSettings = await coordinator.open(
    principal,
    coordinator.conversation.mode,
    {
      model: requestedModel,
      settings: {
        ...coordinator.conversation,
        succeeds: successor && coordinator.conversation.model,
        allowSavedFallback: coordinator.unconfirmed,
      },
    },
  );
  if (wasAbandoned(coordinator, principal)) {
    await coordinator.closePrincipalSession(principal);
    return false;
  }
  rememberOpenedModel(coordinator, principal, requestedModel, openedSettings);
  return true;
}

function wasAbandoned(coordinator: GoalTurnsContext, principal: Actor) {
  return principal.state === "cancelling" ||
    coordinator.queuePaused ||
    coordinator.closing ||
    coordinator.switching;
}

function rememberOpenedModel(
  coordinator: GoalTurnsContext,
  principal: Actor,
  requestedModel: string | undefined,
  openedSettings: Awaited<ReturnType<GoalTurnsContext["open"]>>,
): void {
  const selectedModel =
    principal.session!.capabilities.selectedModel ?? openedSettings.model;
  const previousModel = coordinator.conversation.model;
  const note = successionNote(
    principal.attemptedSuccessor,
    previousModel,
    selectedModel,
  );
  if (note && selectedModel !== previousModel) coordinator.log(principal, note);
  if (
    selectedModel !== previousModel ||
    openedSettings.effort !== coordinator.conversation.effort ||
    !!openedSettings.ultracode !== !!coordinator.conversation.ultracode
  ) {
    coordinator.conversation = {
      ...coordinator.conversation,
      model: selectedModel,
      effort: openedSettings.effort,
      ultracode: !!openedSettings.ultracode,
    };
    coordinator.remember(
      !requestedModel ||
        (openedSettings.model !== requestedModel &&
          openedSettings.model !== previousModel),
    );
  }
}
