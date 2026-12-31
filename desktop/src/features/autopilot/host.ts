import { z } from "zod";
import {
  autopilotIdleMinutes, autopilotMemoryLimits, getWorkspaceScopeId, loginPreference, readAutopilotSettings,
  type AutopilotSettings, type FeatureService, type HostContext,
} from "../api/host";
import type { Requests } from "./shared";

const updateSettings = z.object({
  memoryLimitMiB: z.custom<AutopilotSettings["memoryLimitMiB"]>(
    (memory) => autopilotMemoryLimits.some((limit) => limit === memory),
  ).optional(),
  idleMinutes: z.custom<AutopilotSettings["idleMinutes"]>(
    (duration) => autopilotIdleMinutes.some((minutes) => minutes === duration),
  ).optional(),
  allowsInternet: z.boolean().optional(),
  keepsLogins: z.boolean().optional(),
}).strict();

const asSwitch = (isOn: boolean) => (isOn ? "1" : "0");

function savedSettings(input: unknown, projectId: string): [preference: string, value: string | undefined][] {
  const { keepsLogins, allowsInternet, memoryLimitMiB, idleMinutes } = updateSettings.parse(input);
  return [
    ["memoryLimitMiB", memoryLimitMiB?.toString()],
    ["idleMinutes", idleMinutes?.toString()],
    ["allowsInternet", allowsInternet === undefined ? undefined : asSwitch(allowsInternet)],
    [loginPreference(projectId), keepsLogins === undefined ? undefined : asSwitch(keepsLogins)],
  ];
}

function updateAutopilotSettings(context: HostContext, input: unknown) {
  const projectId = getWorkspaceScopeId(context.workspace());
  for (const [preference, value] of savedSettings(input, projectId))
    if (value !== undefined) context.setPreference(preference, value);
  return readAutopilotSettings(context.preference, projectId);
}

const service: FeatureService<Requests> = (context) => ({
  handlers: {
    settings: () => readAutopilotSettings(context.preference, getWorkspaceScopeId(context.workspace())),
    update: (input) => updateAutopilotSettings(context, input),
  },
});

export default service;
