import {
  autopilotFeatureId, autopilotIdleMinutes, autopilotMemoryLimits, type AutopilotSettings,
} from "./types";

const preferencePrefix = `feature:${autopilotFeatureId}:`;
export const autopilotEnabledKey = `feature:${autopilotFeatureId}`;
export const autopilotDefaults: AutopilotSettings = {
  memoryLimitMiB: 2048, idleMinutes: 5, allowsInternet: true, keepsLogins: false,
};

export function loginPreference(projectId: string) {
  return `keepsLogins:${projectId}`;
}

export function readAutopilotSettings(preference: (key: string) => string | undefined, projectId: string): AutopilotSettings {
  const memory = autopilotMemoryLimits.find((limit) => String(limit) === preference("memoryLimitMiB"));
  const duration = autopilotIdleMinutes.find((minutes) => String(minutes) === preference("idleMinutes"));
  return {
    memoryLimitMiB: memory ?? autopilotDefaults.memoryLimitMiB,
    idleMinutes: duration ?? autopilotDefaults.idleMinutes,
    allowsInternet: preference("allowsInternet") !== "0",
    keepsLogins: preference(loginPreference(projectId)) === "1",
  };
}

export function readStoredAutopilotSettings(preference: (key: string) => string | undefined, projectId: string) {
  return readAutopilotSettings((key) => preference(preferencePrefix + key), projectId);
}
