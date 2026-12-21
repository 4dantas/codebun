const maxRestartsPerWindow = 3;
const restartWindowMs = 5 * 60_000;

export function createRestartBudget() {
  const crashTimes = new Map<string, number[]>();
  return {
    take(serverId: string) {
      const now = Date.now();
      const recent = (crashTimes.get(serverId) ?? []).filter((time) => now - time < restartWindowMs);
      crashTimes.set(serverId, [...recent, now]);
      return recent.length < maxRestartsPerWindow;
    },
    reset(serverId: string) {
      crashTimes.delete(serverId);
    },
  };
}
