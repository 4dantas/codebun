import type { Conversation } from "../domain/types";
import type { ChangeIntegration } from "../ports/change-integration";
import type { EngineProfileLookup } from "../ports/engine-profiles";
import type { ReadReviewGuide } from "../ports/review-guide";
import type { ProposeMemory, SessionContextReaders } from "../ports/session-context";
import type { SessionTools } from "../ports/session-tools";
import type * as actorEvents from "./actor-events";
import type { ApprovalsContext } from "./approvals";
import type { Coordinator } from "./coordinator";
import type * as delegation from "./delegation";
import type * as goalTurns from "./goal-turns";
import type { PrincipalSwitchingContext } from "./principal-switching";
import type * as sessionOpening from "./session-opening";
import type * as voiceHandoffs from "./voice-handoffs";
import type * as workspaceIntegration from "./workspace-integration";

export interface CoordinatorInfrastructure {
  readonly changes: ChangeIntegration;
  readonly sessionTools: SessionTools;
  readonly engineProfile: EngineProfileLookup;
  readonly sessionReaders: SessionContextReaders;
  readonly readReviewGuide: ReadReviewGuide;
  readonly proposeMemory: ProposeMemory;
}

export interface CoordinatorSetup extends CoordinatorInfrastructure {
  readonly resumeId?: string;
  readonly maxActors?: number;
  readonly maxDepth?: number;
  readonly initialConversation?: Pick<Conversation, "engine" | "mode" | "model" | "effort" | "ultracode">;
}

export function goalTurnsContext(
  owner: Coordinator,
): goalTurns.GoalTurnsContext {
  return {
    canUseAutopilot: () => !!owner.autopilot?.canUse(owner.main.id),
    canControlComputer: () => !!owner.computerControl?.canUse(owner.main.id),
    remotePrincipal: () => owner.executionMode?.("principal") === "isolated",
    get writes() {
      return owner.writes;
    },
    get conversation() {
      return owner.conversation;
    },
    set conversation(value) {
      owner.conversation = value;
    },
    requireActor: (...args) => owner.requireActor(...args),
    get main() {
      return owner.main;
    },
    get lastRecordedPromptId() {
      return owner.lastRecordedPromptId;
    },
    set lastRecordedPromptId(value) {
      owner.lastRecordedPromptId = value;
    },
    get turnHadSignal() {
      return owner.turnHadSignal;
    },
    set turnHadSignal(value) {
      owner.turnHadSignal = value;
    },
    get store() {
      return owner.store;
    },
    notify: (...args) => owner.notify(...args),
    get tasks() {
      return owner.tasks;
    },
    stopMain: (...args) => owner.stopMain(...args),
    get planProposal() {
      return owner.planProposal;
    },
    set planProposal(value) {
      owner.planProposal = value;
    },
    configure: (...args) => owner.configure(...args),
    get queuedMessages() {
      return owner.queuedMessages;
    },
    set queuedMessages(value) {
      owner.queuedMessages = value;
    },
    settleAsk: (...args) => owner.settleAsk(...args),
    get closing() {
      return owner.closing;
    },
    set closing(value) {
      owner.closing = value;
    },
    get switching() {
      return owner.switching;
    },
    set switching(value) {
      owner.switching = value;
    },
    closeSegment: (...args) => owner.closeSegment(...args),
    get notice() {
      return owner.notice;
    },
    set notice(value) {
      owner.notice = value;
    },
    get queuePaused() {
      return owner.queuePaused;
    },
    set queuePaused(value) {
      owner.queuePaused = value;
    },
    get attendant() {
      return owner.attendant;
    },
    set attendant(value) {
      owner.attendant = value;
    },
    get handoffs() {
      return owner.handoffs;
    },
    get restoring() {
      return owner.restoring;
    },
    refusal: (...args) => owner.refusal(...args),
    closePrincipalSession: (...args) => owner.closePrincipalSession(...args),
    log: (...args) => owner.log(...args),
    resetTurn: (...args) => owner.resetTurn(...args),
    runActorTurn: (...args) => owner.runActorTurn(...args),
    get changes() {
      return owner.changes;
    },
    requestedModel: (...args) => owner.requestedModel(...args),
    succeedingModel: () => owner.succeedingModel(),
    open: (...args) => owner.open(...args),
    get unconfirmed() {
      return owner.unconfirmed;
    },
    remember: (...args) => owner.remember(...args),
    refreshDelegationUsage: (...args) => owner.refreshDelegationUsage(...args),
    lastRow: (...args) => owner.lastRow(...args),
    handoff: (...args) => owner.handoff(...args),
    context: (...args) => owner.context(...args),
    orchestration: (...args) => owner.orchestration(...args),
    sessionInstructions: (...args) => owner.sessionInstructions(...args),
    get flush() {
      return owner.flush;
    },
    rememberSessionInstructions: (...args) =>
      owner.rememberSessionInstructions(...args),
    said: (...args) => owner.said(...args),
    requestLogin: (...args) => owner.requestLogin(...args),
    get engineProfile() {
      return owner.infrastructure.engineProfile;
    },
    get activity() {
      return owner.activity;
    },
    endNativeAgents: (...args) => owner.endNativeAgents(...args),
  };
}

export function principalSwitchingContext(
  owner: Coordinator,
  methods: Pick<
    PrincipalSwitchingContext,
    "createMainActor" | "readRememberedSettings" | "listEnabledEngines"
  >,
): PrincipalSwitchingContext {
  return {
    ...methods,
    get conversation() {
      return owner.conversation;
    },
    set conversation(conversation) {
      owner.conversation = conversation;
    },
    get main() {
      return owner.main;
    },
    set main(actor) {
      owner.main = actor;
    },
    get queuePaused() {
      return owner.queuePaused;
    },
    set queuePaused(isPaused) {
      owner.queuePaused = isPaused;
    },
    get notice() {
      return owner.notice;
    },
    set notice(notice) {
      owner.notice = notice;
    },
    get switching() {
      return owner.switching;
    },
    set switching(isSwitching) {
      owner.switching = isSwitching;
    },
    get switchTarget() {
      return owner.switchTarget;
    },
    set switchTarget(target) {
      owner.switchTarget = target;
    },
    get unclosedCandidate() {
      return owner.unclosedCandidate;
    },
    set unclosedCandidate(candidate) {
      owner.unclosedCandidate = candidate;
    },
    get planProposal() {
      return owner.planProposal;
    },
    set planProposal(proposal) {
      owner.planProposal = proposal;
    },
    get store() {
      return owner.store;
    },
    get engineProfile() {
      return owner.infrastructure.engineProfile;
    },
    get tasks() {
      return owner.tasks;
    },
    get actors() {
      return owner.actors;
    },
    get reviews() {
      return owner.reviews;
    },
    get restoring() {
      return owner.restoring;
    },
    get closing() {
      return owner.closing;
    },
    get unconfirmed() {
      return owner.unconfirmed;
    },
    notify: () => owner.notify(),
    interruptTask: (taskId) => owner.interruptTask(taskId),
    endNativeAgents: (...args) => owner.endNativeAgents(...args),
    denyPending: (actor) => owner.denyPending(actor),
    requestedModel: () => owner.requestedModel(),
    succeedingModel: () => owner.succeedingModel(),
    log: (...args) => owner.log(...args),
    olderChoice: (...args) => owner.olderChoice(...args),
    availableEngines: () => owner.availableEngines(),
    stopMain: (...args) => owner.stopMain(...args),
    closePrincipalSession: (actor) => owner.closePrincipalSession(actor),
    open: (...args) => owner.open(...args),
    requestLogin: (...args) => owner.requestLogin(...args),
    remember: (...args) => owner.remember(...args),
  };
}

export function delegationContext(
  owner: Coordinator,
): delegation.DelegationContext {
  return {
    get actors() {
      return owner.actors;
    },
    get main() {
      return owner.main;
    },
    get attendant() {
      return owner.attendant;
    },
    get closing() {
      return owner.closing;
    },
    set closing(value) {
      owner.closing = value;
    },
    get tasks() {
      return owner.tasks;
    },
    get maxActors() {
      return owner.maxActors;
    },
    get maxDepth() {
      return owner.maxDepth;
    },
    get conversation() {
      return owner.conversation;
    },
    get changes() {
      return owner.changes;
    },
    canStartTask: (task) => owner.canStartTask?.(task) ?? true,
    supportsRemote: (engine, machineId) => owner.supportsRemote?.(engine, machineId) ?? !machineId,
    delegateTarget: (task) => owner.delegateTarget?.(task),
    executionMode: () => owner.executionMode?.("delegate") ?? "standard",
    delegationDefault: (...args) => owner.delegationDefault(...args),
    availableEngines: (...args) => owner.availableEngines(...args),
    refusal: (...args) => owner.refusal(...args),
    allowedModels: (...args) => owner.allowedModels(...args),
    familyModel: (...args) => owner.familyModel(...args),
    get lastTaskAt() {
      return owner.lastTaskAt;
    },
    set lastTaskAt(value) {
      owner.lastTaskAt = value;
    },
    context: (...args) => owner.context(...args),
    saveTask: (...args) => owner.saveTask(...args),
    handoff: (...args) => owner.handoff(...args),
    get readReviewGuide() {
      return owner.infrastructure.readReviewGuide;
    },
    get pumping() {
      return owner.pumping;
    },
    set pumping(value) {
      owner.pumping = value;
    },
    open: (...args) => owner.open(...args),
    resetTurn: (...args) => owner.resetTurn(...args),
    runActorTurn: (...args) => owner.runActorTurn(...args),
    log: (...args) => owner.log(...args),
    logAuthored: (...args) => owner.logAuthored(...args),
    get flush() {
      return owner.flush;
    },
    settleAsk: (...args) => owner.settleAsk(...args),
    get store() {
      return owner.store;
    },
    requestLogin: (...args) => owner.requestLogin(...args),
    get engineProfile() {
      return owner.infrastructure.engineProfile;
    },
    get activity() {
      return owner.activity;
    },
    endNativeAgents: (...args) => owner.endNativeAgents(...args),
    get reviewDeliveries() {
      return owner.reviewDeliveries;
    },
    get notice() {
      return owner.notice;
    },
    set notice(value) {
      owner.notice = value;
    },
    notify: (...args) => owner.notify(...args),
    get reviewsStarting() {
      return owner.reviewsStarting;
    },
    identity: (...args) => owner.identity(...args),
    submitMessage: (...args) => owner.submitMessage(...args),
    get handoffs() {
      return owner.handoffs;
    },
    get callTaskNotices() {
      return owner.callTaskNotices;
    },
    tellCall: (...args) => owner.tellCall(...args),
    closeSegment: (...args) => owner.closeSegment(...args),
    taskIdentity: (...args) => owner.taskIdentity(...args),
    get loginRequests() {
      return owner.loginRequests;
    },
    dismissLogin: (...args) => owner.dismissLogin(...args),
    denyPending: (...args) => owner.denyPending(...args),
    off: (event, listener) => {
      owner.off(event, listener);
    },
    once: (event, listener) => {
      owner.once(event, listener);
    },
    inboxMessage: (...args) => owner.inboxMessage(...args),
    get routingLearning() {
      return owner.routingLearning;
    },
    routeCandidates: (...args) => owner.routeCandidates(...args),
    get verified() {
      return owner.verified;
    },
    set verified(value) {
      owner.verified = value;
    },
    get autoEscalate() {
      return owner.autoEscalate;
    },
    set autoEscalate(value) {
      owner.autoEscalate = value;
    },
  };
}

export function voiceHandoffsContext(
  owner: Coordinator,
): voiceHandoffs.VoiceHandoffsContext {
  return {
    get store() {
      return owner.store;
    },
    get conversation() {
      return owner.conversation;
    },
    get attendant() {
      return owner.attendant;
    },
    set attendant(value) {
      owner.attendant = value;
    },
    get handoffs() {
      return owner.handoffs;
    },
    closeSegment: (...args) => owner.closeSegment(...args),
    notify: (...args) => owner.notify(...args),
    emit: (...args) => owner.emit(...args),
    requireActor: (...args) => owner.requireActor(...args),
    get switching() {
      return owner.switching;
    },
    get main() {
      return owner.main;
    },
    refusal: (...args) => owner.refusal(...args),
    get queuedMessages() {
      return owner.queuedMessages;
    },
    get notice() {
      return owner.notice;
    },
    submitMessage: (...args) => owner.submitMessage(...args),
    get actors() {
      return owner.actors;
    },
    message: (...args) => owner.message(...args),
    get closing() {
      return owner.closing;
    },
    get tasks() {
      return owner.tasks;
    },
    open: (...args) => owner.open(...args),
    requestLogin: (...args) => owner.requestLogin(...args),
    get engineProfile() {
      return owner.infrastructure.engineProfile;
    },
    resetTurn: (...args) => owner.resetTurn(...args),
    runActorTurn: (...args) => owner.runActorTurn(...args),
    endToolActivities: (...args) => owner.endToolActivities(...args),
    log: (...args) => owner.log(...args),
    get flush() {
      return owner.flush;
    },
    context: (...args) => owner.context(...args),
    identity: (...args) => owner.identity(...args),
    get activity() {
      return owner.activity;
    },
    endNativeAgents: (...args) => owner.endNativeAgents(...args),
    callOf: (...args) => owner.callOf(...args),
    interruptTask: (...args) => owner.interruptTask(...args),
    get callTaskNotices() {
      return owner.callTaskNotices;
    },
  };
}

export function workspaceIntegrationContext(
  owner: Coordinator,
): workspaceIntegration.WorkspaceIntegrationContext {
  return {
    requireActor: (...args) => owner.requireActor(...args),
    get main() {
      return owner.main;
    },
    get tasks() {
      return owner.tasks;
    },
    get reviews() {
      return owner.reviews;
    },
    get reviewDeliveries() {
      return owner.reviewDeliveries;
    },
    integrationSignal: owner.integrationCancellation.signal,
    reviewsStarting: owner.reviewsStarting,
    remotePrincipal: () => owner.executionMode?.("principal") === "isolated",
    latestReview: (...args) => owner.latestReview(...args),
    get restoring() {
      return owner.restoring;
    },
    set restoring(value) {
      owner.restoring = value;
    },
    get conversation() {
      return owner.conversation;
    },
    get changes() {
      return owner.changes;
    },
    get applying() {
      return owner.applying;
    },
    get choosingComparisonGroups() {
      return owner.choosingComparisonGroups;
    },
    saveTask: (...args) => owner.saveTask(...args),
    interruptTask: (...args) => owner.interruptTask(...args),
    cleanWorktrees: (...args) => owner.cleanWorktrees(...args),
    get maxActors() {
      return owner.maxActors;
    },
    get maxDepth() {
      return owner.maxDepth;
    },
    refusal: (...args) => owner.refusal(...args),
    allowedModels: (...args) => owner.allowedModels(...args),
    spawn: (...args) => owner.spawn(...args),
    get switching() {
      return owner.switching;
    },
    get closing() {
      return owner.closing;
    },
    get store() {
      return owner.store;
    },
    notify: (...args) => owner.notify(...args),
    log: (...args) => owner.log(...args),
    get unclosedCandidate() {
      return owner.unclosedCandidate;
    },
    set unclosedCandidate(value) {
      owner.unclosedCandidate = value;
    },
    closePrincipalSession: (...args) => owner.closePrincipalSession(...args),
    get actors() {
      return owner.actors;
    },
    get notice() {
      return owner.notice;
    },
    set notice(value) {
      owner.notice = value;
    },
  };
}

export function actorEventsContext(
  owner: Coordinator,
): actorEvents.ActorEventsContext {
  return {
    saveTask: (...args) => owner.saveTask(...args),
    recordSession: (...args) => owner.recordSession(...args),
    get main() {
      return owner.main;
    },
    get turnHadSignal() {
      return owner.turnHadSignal;
    },
    set turnHadSignal(value) {
      owner.turnHadSignal = value;
    },
    get tools() {
      return owner.tools;
    },
    get store() {
      return owner.store;
    },
    get conversation() {
      return owner.conversation;
    },
    get activity() {
      return owner.activity;
    },
    identity: (...args) => owner.identity(...args),
    notify: (...args) => owner.notify(...args),
    nativeAgentConversations: owner.nativeAgentConversations,
    get nativeAgents() {
      return owner.nativeAgents;
    },
    set nativeAgents(value) {
      owner.nativeAgents = value;
    },
    get plan() {
      return owner.plan;
    },
    set plan(value) {
      owner.plan = value;
    },
    get usageStreams() {
      return owner.usageStreams;
    },
    get usage() {
      return owner.usage;
    },
    get usageChanges() {
      return owner.usageChanges;
    },
    get attendant() {
      return owner.attendant;
    },
    get notice() {
      return owner.notice;
    },
    set notice(value) {
      owner.notice = value;
    },
    log: (...args) => owner.log(...args),
    get flushTimer() {
      return owner.flushTimer;
    },
    set flushTimer(value) {
      owner.flushTimer = value;
    },
    get actors() {
      return owner.actors;
    },
    get writes() {
      return owner.writes;
    },
  };
}

export function sessionOpeningContext(
  owner: Coordinator,
): sessionOpening.SessionOpeningContext {
  return {
    get readers() {
      return owner.infrastructure.sessionReaders;
    },
    get engineProfile() {
      return owner.infrastructure.engineProfile;
    },
    get store() {
      return owner.store;
    },
    get conversation() {
      return owner.conversation;
    },
    get tasks() {
      return owner.tasks;
    },
    get attendant() {
      return owner.attendant;
    },
    identity: (...args) => owner.identity(...args),
    get maxDepth() {
      return owner.maxDepth;
    },
    cachedModels: (...args) => owner.cachedModels(...args),
    offeredModels: (...args) => owner.offeredModels(...args),
    succeedingModel: () => owner.succeedingModel(),
    allowedModels: (...args) => owner.allowedModels(...args),
    orchestration: (...args) => owner.orchestration(...args),
    executionMode: (role) => owner.executionMode?.(role) ?? "standard",
    canUseAutopilot: (actor) => !!owner.autopilot?.canUse(actor.id),
    canControlComputer: (actor) => !!owner.computerControl?.canUse(actor.id),
    get hasTaskBrowser() {
      return !!owner.taskBrowsers;
    },
    get bridgeFor() {
      return owner.bridgeFor;
    },
    get codebunInvocation() {
      return owner.codebunInvocation;
    },
    get mcpSources() {
      return owner.mcpSources;
    },
    get sessionTools() {
      return owner.infrastructure.sessionTools;
    },
    get adapters() {
      return owner.adapters;
    },
    sink: (...args) => owner.sink(...args),
    log: (...args) => owner.log(...args),
    get unconfirmed() {
      return owner.unconfirmed;
    },
    set unconfirmed(value) {
      owner.unconfirmed = value;
    },
    get plan() {
      return owner.plan;
    },
  };
}

export function approvalsContext(owner: Coordinator): ApprovalsContext {
  return {
    get store() {
      return owner.store;
    },
    get conversation() {
      return owner.conversation;
    },
    get closing() {
      return owner.closing;
    },
    get attendant() {
      return owner.attendant;
    },
    get decisions() {
      return owner.decisions;
    },
    get permissions() {
      return owner.permissions;
    },
    set permissions(value) {
      owner.permissions = value;
    },
    saveTask: (...args) => owner.saveTask(...args),
    notify: (...args) => owner.notify(...args),
  };
}
