import tests from "./tests/manifest";
import { t } from "../../../src/i18n/core";
import type { FeatureService } from "./api/host";
import type { FeatureManifest } from "./api/manifest";
import dashboard from "./dashboard/manifest";
import { createWhiteboardService, type WhiteboardHost } from "./excalidraw/host";
import excalidraw from "./excalidraw/manifest";
import git from "./git/manifest";
import lsp from "./lsp/manifest";

export interface HostFeature {
  manifest: FeatureManifest;
  service?: () => Promise<{ default: FeatureService<any, any> }>;
}

const whiteboard = {
  manifest: excalidraw,
  createService: createWhiteboardService,
};

export const hostFeatures: HostFeature[] = [
  { manifest: tests, service: () => import("./tests/host") },
  {
    manifest: dashboard,
    service: () => import("./dashboard/host"),
  },
  { manifest: git, service: () => import("./git/host") },
  { manifest: lsp, service: () => import("./lsp/host") },
  whiteboard,
];

interface WhiteboardPorts extends Omit<
  WhiteboardHost,
  "isDisabled" | "featureOffMessage" | "invalidDrawingMessage"
> {
  isFeatureDisabled(id: string): boolean;
  locale(): keyof FeatureManifest["name"];
}

export function bindWhiteboardService(ports: WhiteboardPorts) {
  const { manifest } = whiteboard;
  return whiteboard.createService({
    ...ports,
    isDisabled: () => ports.isFeatureDisabled(manifest.id),
    featureOffMessage: () =>
      t("plugins.featureOff", { name: manifest.name[ports.locale()] }),
    invalidDrawingMessage: () => t("voice.invalidDrawing"),
  });
}
