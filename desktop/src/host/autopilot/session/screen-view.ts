import type { ComputerScreenshot } from "../../../../../src/domain/computer-control/types";
import { agentNotes } from "../../computer-control/agent-notes";

import { AutopilotScreenState } from "./screen-state";

export async function lookAtScreen(
  screen: AutopilotScreenState,
  note?: string,
): Promise<ComputerScreenshot & { note?: string }> {
  screen.assertScreenAvailable();
  if (screen.pauseHold) return lookAfterPause(screen);
  const revision = screen.screenRevision;
  await screen.inputQueue;
  screen.assertScreenAvailable();
  if (screen.pauseHold) return lookAfterPause(screen);
  const screenshot = await screen.helper!.request({ command: "screenshot", screen: 0 }) as ComputerScreenshot;
  screen.assertScreenAvailable();
  if (screen.pauseHold) return lookAfterPause(screen);
  if (!screen.isCurrent(revision)) throw new Error("Control changed while the screen was being read. Take a new screenshot.");
  screen.needsLook = false;
  screen.returnNote = undefined;
  const notes = [screen.startNote, note].filter(Boolean).join(" ");
  screen.startNote = undefined;
  return { ...screenshot, ...(notes ? { note: notes } : {}) };
}

export async function lookAfterPause(screen: AutopilotScreenState): Promise<ComputerScreenshot & { note?: string }> {
  while (screen.pauseHold) await screen.pauseHold.promise;
  screen.assertScreenAvailable();
  return lookAtScreen(screen, agentNotes.returned);
}
