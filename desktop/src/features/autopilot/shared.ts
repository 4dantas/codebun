import type { AutopilotSettings } from "../api/host";

export interface Requests {
  settings: { input: undefined; output: AutopilotSettings };
  update: { input: Partial<AutopilotSettings>; output: AutopilotSettings };
}
