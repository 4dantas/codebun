import { computerControlFeatureId, type ComputerControlMode } from "./types";

export const computerControlModeKey = `feature:${computerControlFeatureId}:mode`;
export const computerControlEnabledKey = `feature:${computerControlFeatureId}`;
export const computerControlSharingKey = `feature:${computerControlFeatureId}:sharesDesktop`;

export function isDesktopShared(preference: string | undefined) {
  return preference !== "0";
}

export function readComputerControlMode(preference: string | undefined): ComputerControlMode {
  return preference === "auto" ? "auto" : "ask";
}

export function isComputerControlSupported(
  platform: string,
  environment: Record<string, string | undefined>,
) {
  return (
    platform === "linux" &&
    !!environment.DISPLAY &&
    environment.XDG_SESSION_TYPE === "wayland" &&
    /(^|:)gnome(:|$)/i.test(environment.XDG_CURRENT_DESKTOP ?? "")
  );
}
