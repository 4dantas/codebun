import { t } from "../../../src/i18n/core";
import type { FeatureService } from "./api/host";
import type { FeatureManifest } from "./api/manifest";
import autopilot from "./autopilot/manifest";
import computerControl from "./computer-control/manifest";
import dashboard from "./dashboard/manifest";
import { createWhiteboardService, type WhiteboardHost } from "./excalidraw/host";
import excalidraw from "./excalidraw/manifest";
import git from "./git/manifest";
import lsp from "./lsp/manifest";
import tests from "./tests/manifest";

export interface HostFeature {
  manifest: FeatureManifest;
  requiresInstallation?: boolean;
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
  { manifest: computerControl, requiresInstallation: true, service: () => import("./computer-control/host") },
  { manifest: autopilot, requiresInstallation: true, service: () => import("./autopilot/host") },
  whiteboard,
];

interface WhiteboardPorts extends Omit<
  WhiteboardHost,
  "isDisabled" | "invalidDrawingMessage"
> {
  isFeatureDisabled(id: string): boolean;
}

export function bindWhiteboardService(ports: WhiteboardPorts) {
  const { manifest } = whiteboard;
  return whiteboard.createService({
    ...ports,
    isDisabled: () => ports.isFeatureDisabled(manifest.id),
    invalidDrawingMessage: () => t("voice.invalidDrawing"),
  });
}
