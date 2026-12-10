import { t } from "../i18n/core";
import type { Workspace } from "./types";

export function activeRoot(workspace: Workspace) {
  const root = workspace.folders.find((folder) => folder.id === workspace.activeRootId);
  if (!root?.available) throw new Error(t("workspace.activeUnavailable"));
  return root;
}
