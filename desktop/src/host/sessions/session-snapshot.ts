import { autopilotFeatureId } from "../../../../src/domain/autopilot/types";
import { autopilotController } from "../composition/autopilot-vms";
import { visiblePrompt } from "./message-mentions";
import { readGitHubChoice } from "../../../../src/application/github-accounts";
import { terminalScope } from "../sessions/machine-workspace";
import { MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { executionSnapshot } from "../execution/preferences";
import type { AppUpdate } from "../../../../src/domain/updates";
import { patchStats } from "../../../../src/application/best-of-n";
import { limitRange } from "../../../../src/application/limits";
import type { Attachment, Task } from "../../../../src/domain/types";
import { readAgentAccounts } from "../../../../src/application/agent-accounts";
import { providerEngine } from "../../../../src/domain/types";
import { connectionManifest } from "../../../../src/adapters/engines/manifest";
import { iconPackSnapshot, solarExtensionId } from "../../contracts/extensions";
import type { CommandInput, Snapshot, TaskSummary } from "../../contracts/protocol";
import { allProjectsId, projectSpace, readSpaces, isOpenableProject } from "./project-spaces";
import { projectSummaries } from "./host-projects";
import { readPrincipalFailure, resolveSessionWorkState, working, type Parked } from "./session-activity";
import type { DesktopSession } from "../ports/session-port";
import type { SessionProjectionContext } from "./session-projection";
import { themeSnapshot } from "./theme-snapshot";
import { readSessionAutoArchiveDays } from "./session-maintenance";

export function buildSessionSnapshot<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  includeAllCollections: boolean,
): Snapshot {
  const core = context.core;
  const store = core.store;
  const conversationId = core.conversation.id;
  const { projects, projectSpaces, includesSession } = snapshotSpaces(context);
  const principalIdentity = core.identity(core.main);
  let draft: Snapshot["draft"] | undefined;
  const summarizeTasks = () =>
    core.tasks.map((task) => taskSummary(context, task));
  let taskSummaries = includeAllCollections ? summarizeTasks() : undefined;
  let usageByActor = includeAllCollections
    ? Object.fromEntries(core.usage)
    : undefined;
  const { requestedSettings, previousTarget, modelEngine } =
    snapshotConfiguration(context, core);
  const goal = core.goalStatus();
  return {
    revision: core.revision,
    version: context.options.version,
    locale: context.locale,
    notificationsEnabled: context.notifications,
    welcome: context.isWelcomeScreen,
    projects,
    projectSpaces,
    execution: executionSnapshot(core),
    conversation: core.conversation,
    principal: snapshotPrincipal(core, principalIdentity),
    sessionState: resolveSessionWorkState(store, conversationId, core, {
      hasFinished: context.finishedConversations.has(conversationId),
    }),
    failedBackgroundSessions: [...context.parked.values()]
      .filter(({ core }) => includesSession(core) && !working(core) && readPrincipalFailure(core.store, core.conversation.id))
      .map(({ core }) => core.conversation.id),
    model: core.selectedModel(),
    modelCatalogue: {
      engine: modelEngine,
      models: context.pickerModels(core, modelEngine),
    },
    goal: goal && { ...goal, objective: visiblePrompt({ text: goal.objective, mentionRanges: goal.mentionRanges }) },
    planProposal: core.planProposal,
    get tasks() {
      return (taskSummaries ??= summarizeTasks());
    },
    ...snapshotSessionActivity(core, context.updates, context.appUpdate),
    switching: core.switching || !!requestedSettings,
    switchTarget: pendingSwitchTarget(core, previousTarget, requestedSettings),
    background: [...context.parked.values()]
      .filter(({ core }) => includesSession(core) && working(core))
      .map((parked) => backgroundSummary(context, parked)),
    get usage() {
      return (usageByActor ??= Object.fromEntries(core.usage));
    },
    usageReports: core.usageReports,
    usageLoading: core.usageLoading,
    ...snapshotDesktopServices(context, store),
    get draft() {
      return (draft ??= {
        text: store.preference(`draft:${conversationId}`) || "",
        attachments: readDraftAttachments(store.preference(`attachments:${conversationId}`)),
      });
    },
  };
}

function projectGitHubLogins(
  store: Parameters<typeof readGitHubChoice>[0],
  workspace: DesktopSession["conversation"]["workspace"],
  spaceId: string,
) {
  if (workspace.id === MACHINE_WORKSPACE_ID) return;
  const logins: Record<string, string> = {};
  try {
    const inherited = readGitHubChoice(store, { spaceId });
    for (const folder of workspace.folders) {
      const choice = readGitHubChoice(store, { workspaceId: workspace.id, rootId: folder.id }) ?? inherited;
      if (choice?.mode === "account") logins[folder.id] = choice.login;
      if (choice?.mode === "disabled") logins[folder.id] = "";
    }
    return Object.keys(logins).length ? logins : undefined;
  } catch {
    return undefined;
  }
}

function snapshotSpaces<Session extends DesktopSession>(context: SessionProjectionContext<Session>) {
  const { store, conversation } = context.core;
  const catalog = readSpaces(store);
  const currentId = projectSpace(catalog, conversation.workspace.id);
  const githubLogins = projectGitHubLogins(store, conversation.workspace, currentId);
  const selectedId = context.spaces.selectedId(catalog, conversation.workspace.id);
  const projects = projectSummaries(store, context.isWelcomeScreen ? undefined : conversation.workspace.id);
  const waiting = new Set([...context.parked.values()]
    .filter(({ core }) => core.permissions.length > 0)
    .map(({ core }) => projectSpace(catalog, core.conversation.workspace.id)));
  const bySpace = new Map<string, typeof projects>();
  for (const project of projects) {
    const spaceId = projectSpace(catalog, project.workspaceId);
    const existing = bySpace.get(spaceId);
    if (existing) existing.push(project);
    else bySpace.set(spaceId, [project]);
  }
  const spaces = catalog.spaces.map((space) => ({
    ...space,
    workspaceIds: (bySpace.get(space.id) ?? []).map((project) => project.workspaceId),
    waiting: waiting.has(space.id),
    canOpen: (bySpace.get(space.id) ?? []).some(isOpenableProject),
  }));
  const includesProject = (workspaceId: string) =>
    workspaceId === MACHINE_WORKSPACE_ID || selectedId === allProjectsId || projectSpace(catalog, workspaceId) === selectedId;
  return {
    projects: selectedId === allProjectsId ? projects : bySpace.get(selectedId) ?? [],
    projectSpaces: { selectedId, currentId, spaces, ...(githubLogins && { githubLogins }) },
    includesSession: (core: Session) => includesProject(core.conversation.workspace.id),
  };
}

function isDraftAttachment(attachment: Partial<Attachment> | null): attachment is Attachment {
  return !!attachment && typeof attachment.id === "string" &&
    typeof attachment.name === "string" &&
    ((attachment.kind === "text" && typeof attachment.text === "string") ||
      (attachment.kind === "file" && typeof attachment.path === "string"));
}

export function readDraftAttachments(preference: string | undefined): Attachment[] {
  if (!preference) return [];
  try {
    const attachments: unknown = JSON.parse(preference);
    return Array.isArray(attachments) ? attachments.filter(isDraftAttachment) : [];
  } catch {
    return [];
  }
}

function snapshotConfiguration<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  core: Session,
) {
  const requestedSettings =
    context.pendingSettings?.core === core
      ? context.pendingSettings.settings
      : undefined;
  const previousTarget = core.switchTarget ?? {
    engine: core.conversation.engine,
    mode: core.conversation.mode,
    model: core.conversation.model,
    effort: core.conversation.effort,
    ultracode: core.conversation.ultracode,
  };
  const modelEngine = requestedSettings?.engine ?? previousTarget.engine;
  return { requestedSettings, previousTarget, modelEngine };
}

function snapshotPrincipal(
  core: DesktopSession,
  identity: ReturnType<DesktopSession["identity"]>,
): Snapshot["principal"] {
  return {
    id: core.main.id,
    ...(core.main.machineName && {machineName:core.main.machineName}),
    ...(core.taskBrowsers?.isLive(core.main.id) && { liveDesktop: true }),
    engine: core.main.engine,
    model: identity.model,
    effort: identity.effort,
    state: core.main.state,
    busy: !!core.main.busy,
    startedAt: core.main.busy ? core.main.startedAt : undefined,
  };
}

function snapshotSessionActivity(
  core: DesktopSession,
  updates: Snapshot["updates"],
  appUpdate: AppUpdate | undefined,
) {
  return {
    nativeAgents: core.nativeAgents,
    activity: Object.fromEntries(core.activity),
    permissions: core.permissions,
    queue: core.queuedMessages,
    queuePaused: core.queuePaused,
    loginRequests: core.loginRequests,
    notice: core.notice,
    delegation: core.delegation,
    autoDelegate: core.autoDelegate,
    routingLearning: core.routingLearning,
    autoEscalate: core.autoEscalate,
    reviewDeliveries: core.reviewDeliveries,
    sessionAutoArchiveDays: readSessionAutoArchiveDays(core.store),
    updates,
    appUpdate: appUpdate ?? null,
    availability: {
      space: core.spaceAvailability(),
      workspace: core.workspaceAvailability(),
      session: core.conversation.availability,
      agents: core.availableEngines(),
    },
    limits: { maxActors: core.maxActors, maxDepth: core.maxDepth },
    limitRange,
    plan: core.plan,
  };
}

function snapshotDesktopServices<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  store: Session["store"],
) {
  const accounts = readAgentAccounts(store);
  const ids = context.plugins.ids();
  const plugins = ids.map((engine) => {
    const manifest = connectionManifest(engine);
    const tag = accounts.find(account => account.id === engine)?.tag;
    return {
      ...manifest,
      ...(tag ? { accountTag: tag, provider: providerEngine(engine), name: `${manifest.name} · ${tag}` } : {}),
      connected: context.plugins.connected(engine),
      probe: context.probes.find((plugin) => plugin.id === engine)?.probe,
    };
  });
  const features = context.features.map();
  const cores = [context.core, ...[...context.parked.values()].map((parked) => parked.core)];
  return {
    plugins: plugins.sort((left, right) => ids.indexOf(providerEngine(left.id)) - ids.indexOf(providerEngine(right.id))),
    features,
    canUseAutopilot: !context.isWelcomeScreen && !!context.core.autopilot?.canUse(context.core.main.id),
    autopilotSetup: features[autopilotFeatureId] ? autopilotController.setup() : undefined,
    autopilotScreens: features[autopilotFeatureId] ? cores.flatMap((core) => core.autopilot?.states() ?? []) : [],
    canControlComputer: !context.isWelcomeScreen && !!context.core.computerControl?.canUse(context.core.main.id),
    featureManifests: context.features.listCatalogManifests(),
    themes: themeSnapshot(
      context.core.store,
      context.isWelcomeScreen
        ? undefined
        : context.core.conversation.workspace.id,
    ),
    iconPacks: iconPackSnapshot(store.preference(solarExtensionId)),
    rtk: context.rtk,
    terminals: context.terminals.list(terminalScope(context.core.conversation.workspace)),
    voice: context.voice.state(),
    sideConversation: context.btw.state(),
    computerControl: cores
      .map((core) => core.computerControl?.state())
      .find((state) => !!state),
  };
}

function pendingSwitchTarget(
  core: DesktopSession,
  target: NonNullable<Snapshot["switchTarget"]>,
  requested: CommandInput<"configure"> | undefined,
): Snapshot["switchTarget"] {
  if (!requested) return core.switchTarget;
  const isEngineChanging =
    !!requested.engine && requested.engine !== target.engine;
  const isModelChanging =
    "model" in requested && requested.model !== target.model;
  return {
    ...target,
    ...requested,
    ...(isEngineChanging && !("model" in requested)
      ? { model: undefined }
      : {}),
    ...(isEngineChanging || isModelChanging
      ? { effort: requested.effort }
      : {}),
  };
}

function backgroundSummary<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  { core }: Parked<Session>,
) {
  const { conversation } = core;
  const isWaiting = core.permissions.length > 0;
  return {
    id: conversation.id,
    title: conversation.title,
    engine: conversation.engine,
    workspace: conversation.workspace.name,
    workspaceId: conversation.workspace.id,
    workspacePath:
      conversation.workspace.source || conversation.workspace.folders[0]?.path,
    waiting: isWaiting,
    state: isWaiting ? ("waiting" as const) : ("running" as const),
    startedAt: context.workStartedAt(core),
  };
}

export function taskSummary<Session extends DesktopSession>(
  context: SessionProjectionContext<Session>,
  source: Task,
): TaskSummary {
  const task = context.core.taskBrowsers?.isLive(source.id)
    ? { ...source, liveBrowser: true }
    : source;
  const change = task.changeSet;
  if (!change?.patch) return task;
  const { patch, ...summary } = change;
  if (
    summary.filesChanged !== undefined &&
    summary.linesAdded !== undefined &&
    summary.linesRemoved !== undefined
  )
    return { ...task, changeSet: summary };

  let cached = context.patchSummaries.get(change);
  if (cached?.patch !== patch) {
    cached = { patch, stats: patchStats(patch) };
    context.patchSummaries.set(change, cached);
  }
  return { ...task, changeSet: { ...cached.stats, ...summary } };
}
