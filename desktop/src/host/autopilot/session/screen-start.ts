import { ScreenVmMemoryError } from "../screen-vm";

import { turnEndedMessage, AutopilotScreenState } from "./screen-state";
import { MemoryWatch } from "./memory-watch";

export async function startScreen(
  screen: AutopilotScreenState,
  { memory, stopInBackground }: { memory: MemoryWatch; stopInBackground(reason?: unknown): void },
) {
  try {
    const { signal } = screen.lifetime;
    const vm = await startVm(screen);
    screen.vm = vm;
    signal.throwIfAborted();
    screen.helper = vm.openHelper((event) => {
      if (event.event === "closed") stopInBackground();
    });
    await screen.helper.request({ command: "start" });
    signal.throwIfAborted();
    if (vm.ended.aborted) throw new Error("The Autopiloto screen closed.");
    vm.ended.addEventListener("abort", () => stopInBackground(), { once: true, signal });
    memory.schedule();
    screen.ports.changed();
  } catch (failure) {
    stopInBackground(failure);
    throw failure;
  }
}

async function startVm(screen: AutopilotScreenState) {
  const { vms, settings, allowsInternet, loginProfileId } = screen.ports;
  const { signal } = screen.lifetime;
  for (;;) {
    assertStillWanted(screen);
    try {
      return await vms.start({ memoryLimitMiB: settings.memoryLimitMiB, allowsInternet, loginProfileId, signal });
    } catch (failure) {
      if (!(failure instanceof ScreenVmMemoryError)) throw failure;
      assertStillWanted(screen);
      if (!await screen.ports.releaseIdleScreen()) throw failure;
    }
  }
}

function assertStillWanted(screen: AutopilotScreenState) {
  screen.lifetime.signal.throwIfAborted();
  if (!screen.isTurnRunning) throw new Error(turnEndedMessage);
}
