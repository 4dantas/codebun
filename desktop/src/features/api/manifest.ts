export { autopilotFeatureId } from "../../../../src/domain/autopilot/types";

export interface LocalizedText {
  pt: string;
  en: string;
  es?: string;
  fr?: string;
  de?: string;
}

export interface FeatureManifest {
  id: string;
  name: LocalizedText;
  description?: LocalizedText;
  publisher?: string;
  homepage?: string;
  license?: string;
  version?: string;
  icon?: string;
  contributes?: readonly (
    | "view"
    | "panel"
    | "status"
    | "settings"
    | "commands"
    | "editor"
    | "whiteboard"
    | "fileEditor"
  )[];
  isHiddenFromCatalog?: boolean;
  requiresEnabledFlag?: boolean;
  view?: {
    shortcut?: string;
    keywords?: string;
    group?: "settings";
    order?: number;
    isHiddenFromTabBar?: boolean;
  };
  panel?: { label: LocalizedText; icon: string; onDemand?: boolean };
  settings?: {
    within?: string;
  };
  commands?: readonly {
    id: string;
    title: LocalizedText;
    icon: string;
    group: LocalizedText;
    keywords: string;
    action: "view" | "panel" | "whiteboard" | "toggleBlame" | "clearTestRuns";
    requiresEnabledFlag?: boolean;
    order?: number;
  }[];
}

export const featureIdPattern = /^[a-z][a-z0-9-]*$/;

export function defineFeature(manifest: FeatureManifest): FeatureManifest {
  if (!featureIdPattern.test(manifest.id)) throw new Error(`Plugin id "${manifest.id}" is not [a-z0-9-]`);
  if ((manifest.view || manifest.settings) && !manifest.icon)
    throw new Error(`Feature "${manifest.id}" declares a view or a settings section and no icon`);
  return manifest;
}

export interface Request {
  input: unknown;
  output: unknown;
}
export type RequestMap<R = any> = Record<keyof R, Request>;
export type EventMap<E = any> = Record<keyof E, unknown>;
