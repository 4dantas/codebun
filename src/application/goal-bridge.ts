import type { NativeSession } from "../domain/types";
import type { GoalTurnsContext } from "./goal-turns";
import { withTimeout } from "./timeout";
import { recordPerformance } from "./performance";

const BRIDGE_STARTUP_TIMEOUT_MS = 4000;
const BRIDGE_PROBE_INTERVAL_MS = 400;

async function isBridgeReady(session: NativeSession, shouldStop: () => boolean) {
  if (!session.isGoalBridgeReady) return true;
  const deadline = performance.now() + BRIDGE_STARTUP_TIMEOUT_MS;
  try {
    while (!shouldStop()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (await withTimeout(session.isGoalBridgeReady(), remaining)) return true;
      if (shouldStop() || deadline - performance.now() <= BRIDGE_PROBE_INTERVAL_MS) break;
      await new Promise((resolve) => setTimeout(resolve, BRIDGE_PROBE_INTERVAL_MS));
    }
  } catch {
    return false;
  }
  return false;
}

export async function ensureGoalBridge(
  coordinator: GoalTurnsContext,
  reconnect: () => Promise<boolean>,
) {
  const principal = coordinator.main;
  const shouldStop = () => coordinator.closing || coordinator.switching ||
    coordinator.queuePaused || principal.state === "cancelling";
  const ready = await isBridgeReady(principal.session!, shouldStop);
  if (shouldStop()) return "interrupted";
  if (ready) return "ready";
  await coordinator.closePrincipalSession(principal);
  if (shouldStop() || !await reconnect()) return "interrupted";
  const recovered = await isBridgeReady(principal.session!, shouldStop);
  if (shouldStop()) return "interrupted";
  recordPerformance(coordinator, {
    kind: "bridge",
    projectId: coordinator.conversation.workspace.activeRootId,
    recovered,
  });
  return recovered ? "ready" : "unavailable";
}
