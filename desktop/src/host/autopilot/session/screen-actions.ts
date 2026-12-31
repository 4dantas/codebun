import type { AutopilotAction } from "../../../../../src/domain/autopilot/types";
import { refuseEmbeddedSecret } from "../../../../../src/domain/autopilot/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../../src/domain/computer-control/types";
import type { AutopilotOutcome } from "../../../../../src/ports/autopilot";
import { t } from "../../../../../src/i18n/core";
import { stepDetail } from "../../computer-control/action-approval";
import { agentNotes } from "../../computer-control/agent-notes";
import { SCREEN_SETTLE_MS, requestInput } from "../../computer-control/control-session";
import { ComputerHelperFailure } from "../../computer-control/helper-process";
import { waitForTime } from "./clock";
import { copyProjectFiles, saveGuestFile } from "./project-files";

import type { InputApproval } from "../../computer-control/approved-inputs";
import { Handover } from "./screen-ports";
import { AutopilotScreenState } from "./screen-state";
import { lookAtScreen, lookAfterPause } from "./screen-view";
import { applyControl } from "./screen-controls";

const MILLISECONDS_PER_SECOND = 1_000;

type StepAction = Exclude<AutopilotAction, { type: "release" }>;
type AgentAction = Exclude<StepAction, { type: "askPerson" }>;
type GuestAction = Extract<AutopilotAction, { type: "open" | "run" | "copyProject" | "saveFile" }>;

export async function performScreenStep(
  screen: AutopilotScreenState,
  action: StepAction,
  arrivedDuringStep: boolean,
): Promise<AutopilotOutcome> {
  screen.assertScreenAvailable();
  if (screen.pauseHold) return lookAfterPause(screen);
  if (action.type === "askPerson") return handOver(screen, action.purpose);
  if (arrivedDuringStep || screen.returnNote) return lookAtScreen(screen, screen.returnNote ?? agentNotes.lookFirst);
  if ("purpose" in action) screen.purpose = action.purpose;
  return performAgentAction(screen, action);
}

async function performAgentAction(screen: AutopilotScreenState, action: AgentAction): Promise<AutopilotOutcome> {
  switch (action.type) {
    case "screenshot":
      screen.show("screenshot");
      return lookAtScreen(screen);
    case "wait":
      screen.show("wait");
      await waitForTime(screen.ports.clock, action.seconds * MILLISECONDS_PER_SECOND, screen.lifetime.signal);
      return lookAtScreen(screen);
    case "open":
    case "run":
    case "copyProject":
    case "saveFile":
      return performGuestAction(screen, action);
    default:
      return performInput(screen, action);
  }
}

async function handOver(screen: AutopilotScreenState, request: string) {
  const handover: Handover = { request, wasAccepted: false, returned: Promise.withResolvers<void>() };
  screen.handover = handover;
  try {
    const allows = await screen.ask("askPerson", { title: t("autopilot.handoverTitle"), detail: request }, "handover");
    if (allows) applyControl(screen, "takeControl");
    if (!handover.wasAccepted) return await lookAtScreen(screen, agentNotes.handoverDeclined);
    await handover.returned.promise;
    return await lookAtScreen(screen, agentNotes.handoverFinished);
  } finally {
    screen.handover = undefined;
    screen.ports.changed();
  }
}

async function performGuestAction(screen: AutopilotScreenState, action: GuestAction) {
  const vm = screen.vm!;
  const { signal } = screen.lifetime;
  const revision = screen.screenRevision;
  const assertCurrent = () => screen.assertAgentControl(revision);
  switch (action.type) {
    case "open":
      return openPage(screen, action.url, assertCurrent);
    case "run":
      refuseEmbeddedSecret(action.command);
      screen.show("run");
      assertCurrent();
      return vm.run({ script: action.command, isBackground: action.background, timeoutMs: action.timeoutSeconds * MILLISECONDS_PER_SECOND });
    case "copyProject":
      screen.show("copyProject");
      assertCurrent();
      return copyProjectFiles(vm, { directory: screen.ports.workingDirectory(), signal, assertCurrent });
    case "saveFile":
      screen.show("saveFile");
      assertCurrent();
      return saveGuestFile(vm, action.path, screen.ports.exportDirectory, signal);
  }
}

async function openPage(screen: AutopilotScreenState, url: string, assertCurrent: () => void) {
  const vm = screen.vm!;
  refuseEmbeddedSecret(url);
  screen.show("open", url);
  const page = await screen.enqueueInput(async () => {
    assertCurrent();
    return vm.openPage(url);
  });
  screen.approvals.reset();
  return { ...await lookAtScreen(screen), ...(page.url ? { url: page.url } : {}) };
}

interface ScreenInput {
  input: ComputerInput;
  revision: number;
  approval?: InputApproval;
}

async function performInput(screen: AutopilotScreenState, action: ComputerInput & { next?: ForeseenInput[] }) {
  const { next = [], ...input } = action;
  if (screen.needsLook) {
    screen.approvals.assertNoSecrets(input, next);
    return lookAtScreen(screen, agentNotes.lookFirst);
  }
  const revision = screen.screenRevision;
  const approval = await screen.approvals.confirm(input, next, {
    readPage: () => screen.vm!.readPage(),
    automatic: screen.ports.automatic,
    ask: (prompt) => screen.ask(input.type, prompt),
    isCurrent: () => screen.isCurrent(revision) && !screen.isPersonControlling && !screen.pauseHold,
  });
  const didSend = await sendInput(screen, { input, revision, approval });
  if (didSend && screen.isCurrent(revision)) screen.approvals.remember(input, approval);
  if (didSend) await waitForTime(screen.ports.clock, SCREEN_SETTLE_MS, screen.lifetime.signal);
  if (screen.pauseHold) return lookAfterPause(screen);
  return lookAtScreen(screen, screen.returnNote ?? deliveryNote(didSend, approval));
}

function deliveryNote(didSend: boolean, approval?: InputApproval) {
  if (!didSend) return agentNotes.screenChanged;
  return approval?.foreseenCount ? agentNotes.sequenceApproved : undefined;
}

function sendInput(screen: AutopilotScreenState, { input, revision, approval }: ScreenInput) {
  const isSuperseded = () => !screen.isCurrent(revision) || !!screen.pauseHold
    || (approval?.isAutomatic && !screen.ports.automatic.status);
  return screen.enqueueInput(async () => {
    screen.assertScreenAvailable();
    if (isSuperseded()) return false;
    screen.show(input.type, stepDetail(input));
    screen.assertScreenAvailable();
    if (isSuperseded()) return false;
    const stability = approval ? "screen" : input.type === "scroll" ? "nothing" : "target";
    await screen.helper!.request(requestInput(input, stability, false));
    return true;
  }).catch((failure) => {
    if (failure instanceof ComputerHelperFailure && failure.code === "screenChanged") return false;
    throw failure;
  });
}
