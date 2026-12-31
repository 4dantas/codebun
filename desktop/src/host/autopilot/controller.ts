import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentManifest } from "../../../../src/adapters/engines/manifest";
import type { Actor } from "../../../../src/application/actor";
import { readStoredAutopilotSettings } from "../../../../src/domain/autopilot/settings";
import type { AutopilotAction } from "../../../../src/domain/autopilot/types";
import type { AutomaticPermissionMode } from "../../../../src/domain/computer-control/types";
import { activeRoot } from "../../../../src/domain/workspace";
import { getWorkspaceScopeId } from "../../../../src/domain/workspace-scope";
import type { Autopilot } from "../../../../src/ports/autopilot";
import type { AutopilotControl, AutopilotSetup, PersonInput } from "../../contracts/autopilot";
import { AutomaticPermissions } from "../computer-control/automatic-permissions";
import type { DesktopSession } from "../ports/session-port";
import type { ScreenVms } from "./screen-vm";
import { AutopilotSession, stoppedMessage } from "./session/screen-session";
import { autopilotClock, type AutopilotClock } from "./session/clock";
import { ConversationAutopilot } from "./conversation-autopilot";

export interface HeldScreen {
  id: string;
  owner: ConversationAutopilot;
  actorId: string;
  screenName?: string;
  screen: AutopilotSession;
  turn?: object;
}

interface ScreenRequest {
  core: DesktopSession;
  actor: Actor;
  screenName?: string;
  directory: string;
  action: Exclude<AutopilotAction, { type: "release" }>;
  turn: object;
}

const loginsInUseNote = "This screen starts without the saved sign-ins of the project because another screen is using them.";

export class AutopilotController {
  private readonly screens = new Map<string, HeldScreen>();
  private setupState: AutopilotSetup = { status: "unsupported" };
  private pendingChange?: { kind: "install" | "uninstall"; change: Promise<AutopilotSetup> };
  private setupVersion = 0;
  private readonly setupListeners = new Set<() => void>();
  private readonly stopWatchingSetup: () => void;

  constructor(private readonly vms: ScreenVms, private readonly clock: AutopilotClock) {
    this.stopWatchingSetup = vms.onSetupChange(() => void this.refreshSetup());
  }

  attach(core: DesktopSession, directory: string): Autopilot {
    return new ConversationAutopilot(core, directory, this);
  }

  setup() {
    return this.setupState;
  }

  async refreshSetup() {
    const version = ++this.setupVersion;
    const setup = await this.readSetup(() => this.vms.setup());
    if (version === this.setupVersion) this.publishSetup(setup);
    return this.setupState;
  }

  async prepare() {
    const setup = await this.refreshSetup();
    if (!["needsInstall", "needsSharedKernelConsent"].includes(setup.status)) return setup;
    const outdated = await this.vms.findOutdatedInstallation();
    return outdated ? this.install(outdated) : setup;
  }

  install(options: { allowsSharedKernel?: boolean } = {}) {
    return this.queueChange("install", () => this.vms.install(options));
  }

  uninstall() {
    return this.queueChange("uninstall", async () => {
      await this.stop();
      return this.vms.uninstall();
    });
  }

  private queueChange(kind: "install" | "uninstall", work: () => Promise<AutopilotSetup>) {
    const previous = this.pendingChange;
    if (previous?.kind === kind) return previous.change;
    const change = (previous ? previous.change.then(() => this.changeInstallation(work)) : this.changeInstallation(work))
      .finally(() => {
        if (this.pendingChange?.change === change) this.pendingChange = undefined;
      });
    this.pendingChange = { kind, change };
    return change;
  }

  async forgetLogins(projectId: string) {
    const signedIn = [...this.screens.values()].filter(({ screen }) => screen.loginProfileId === projectId);
    await Promise.all(signedIn.map(({ screen }) => screen.stop()));
    await this.vms.forgetLogins(projectId);
  }

  async dispose() {
    this.stopWatchingSetup();
    await this.stop();
  }

  onSetupChange(listener: () => void) {
    this.setupListeners.add(listener);
    return () => this.setupListeners.delete(listener);
  }

  async open(owner: ConversationAutopilot, request: ScreenRequest) {
    const { actor, screenName, action, turn } = request;
    let current = this.find(owner, actor.id, screenName);
    while (current?.screen.isStopped) {
      await current.screen.stop();
      current = this.find(owner, actor.id, screenName);
    }
    owner.assertCanOpen(actor.id, turn);
    return (current?.screen ?? this.startScreen(owner, request)).perform(action);
  }

  private startScreen(owner: ConversationAutopilot, { core, actor, screenName, directory, action, turn }: ScreenRequest) {
    const id = randomUUID();
    const conversationId = core.conversation.id;
    const projectId = getWorkspaceScopeId(core.conversation.workspace);
    const readSettings = () => readStoredAutopilotSettings((key) => core.store.preference(key), projectId);
    const settings = readSettings();
    const areLoginsInUse = settings.keepsLogins && this.hasOpenLogins(projectId);
    const screen = new AutopilotSession({
      vms: this.vms,
      clock: this.clock,
      screenId: id,
      screenName,
      startNote: areLoginsInUse ? loginsInUseNote : undefined,
      actorId: actor.id,
      conversationId,
      agent: { agent: actor === core.main ? agentManifest(actor.engine).name : core.identity(actor).name, engine: actor.engine },
      settings,
      allowsInternet: () => readSettings().allowsInternet,
      loginProfileId: settings.keepsLogins && !areLoginsInUse ? projectId : undefined,
      workingDirectory: () => actor.metrics?.cwd ?? actor.task?.changeSet?.executionRoot ?? activeRoot(core.conversation.workspace).path,
      exportDirectory: join(directory, "autopilot", `session-${encodeURIComponent(conversationId)}`),
      automatic: new AutomaticPermissions(core),
      requestPermission: (request) => core.requestPermission(actor.id, request),
      findPermission: (permissionId) => core.permissions.find((permission) => permission.id === permissionId),
      denyPermission: (permissionId) => core.answer(permissionId, { allow: false }),
      dismissSecretRequest: () => {
        const request = core.permissions.find((permission) => permission.privateUse?.screenId === id);
        if (request) core.answer(request.id, { allow: false });
      },
      releaseIdleScreen: () => this.releaseIdleScreen(),
      changed: () => core.notify(),
      ended: () => {
        this.screens.delete(id);
        core.notify();
      },
    }, "purpose" in action ? action.purpose : "");
    this.screens.set(id, { id, owner, actorId: actor.id, screenName, screen, turn });
    core.notify();
    return screen;
  }

  private hasOpenLogins(projectId: string) {
    return [...this.screens.values()].some(({ screen }) => !screen.isStopped && screen.loginProfileId === projectId);
  }

  private async releaseIdleScreen() {
    const idleScreens = [...this.screens.values()].map(({ screen }) => screen).filter((screen) => screen.isIdle);
    if (!idleScreens.length) return false;
    const leastRecent = idleScreens.reduce((oldest, screen) => screen.lastUse < oldest.lastUse ? screen : oldest);
    await leastRecent.stop().catch((failure) => console.error("Autopiloto shutdown:", failure));
    return true;
  }

  screensOf(owner: ConversationAutopilot) {
    return [...this.screens.values()].filter((held) => held.owner === owner);
  }

  find(owner: ConversationAutopilot, actorId: string, screenName?: string) {
    return this.screensOf(owner).find((held) => held.actorId === actorId && held.screenName === screenName);
  }

  frame(screenId: string, after?: number) {
    return this.screens.get(screenId)?.screen.readFrame(after) ?? { state: "closed" as const };
  }

  input(screenId: string, input: PersonInput) {
    return this.screens.get(screenId)?.screen.sendPersonInput(input);
  }

  set(screenId: string, action: AutopilotControl) {
    const held = this.screens.get(screenId);
    if (action !== "stop") return held?.screen.setControl(action);
    held?.owner.refuseNewScreens(held.actorId);
    return held?.screen.stop(new Error(stoppedMessage));
  }

  answer(permissionId: string, allow: boolean, mode?: AutomaticPermissionMode) {
    for (const { screen, owner } of this.screens.values()) {
      if (!screen.isAwaiting(permissionId)) continue;
      if (allow && mode) screen.enableAutomaticPermissions(mode);
      owner.answer(permissionId, allow);
      return;
    }
  }

  async stop() {
    await Promise.all([...this.screens.values()].map(({ screen }) => screen.stop()));
  }

  private async changeInstallation(change: () => Promise<AutopilotSetup>) {
    this.setupVersion++;
    this.publishSetup({ ...this.setupState, status: "installing" });
    const setup = await this.readSetup(change);
    this.setupVersion++;
    this.publishSetup(setup);
    return setup;
  }

  private async readSetup(read: () => Promise<AutopilotSetup>): Promise<AutopilotSetup> {
    try {
      return await read();
    } catch (failure) {
      return { status: "failed", failure: failure instanceof Error ? failure.message : String(failure) };
    }
  }

  private publishSetup(setup: AutopilotSetup) {
    if (JSON.stringify(this.setupState) === JSON.stringify(setup)) return;
    this.setupState = setup;
    for (const listener of this.setupListeners) listener();
  }
}

export function createAutopilotController(vms: ScreenVms, { clock = autopilotClock }: { clock?: AutopilotClock } = {}) {
  return new AutopilotController(vms, clock);
}
