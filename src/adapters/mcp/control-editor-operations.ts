import { isAbsolute, resolve } from "node:path";
import { t } from "../../i18n/core";
import type { Coordinator } from "../../application/coordinator";

function resolveActorPath(core: Coordinator, actorId: string, path: string) {
  if (isAbsolute(path)) return path;
  const actor = core.actor(actorId);
  const folder = core.conversation.workspace.folders.find(folder =>
    folder.id === (actor.task?.rootId ?? core.conversation.workspace.activeRootId));
  const directory = actor.metrics?.cwd ?? actor.task?.changeSet?.executionRoot ?? folder?.path;
  return directory ? resolve(directory, path) : path;
}

export function showInPanel(core: Coordinator, actorId: string, target: { url?: string; path?: string; line?: number }) {
  if (!target.url === !target.path) throw new Error(t("control.panelTarget"));
  const path = target.path && resolveActorPath(core, actorId, target.path);
  core.emit("panelShow", {
    conversationId: core.conversation.id,
    ...(target.url ? { url: target.url } : { path, line: target.line }),
  });
  if (core.editor?.isConversationOpen() === false)
    return { shown: false, reason: t("control.panelNotOpen") };
  return { shown: true };
}

export function drawOnWhiteboard(core: Coordinator, request: string) {
  if (core.editor?.canDrawOnWhiteboard() === false)
    return { requested: false, reason: t("control.whiteboardUnavailable") };
  core.emit("whiteboardRequest", {
    conversationId: core.conversation.id,
    request,
  });
  return { requested: true };
}

function requireEditor(core: Coordinator) {
  if (!core.editor) throw new Error(t("control.editorUnavailable"));
  return core.editor;
}

export function readDiagnostics(core: Coordinator, actorId: string, paths: string[] | undefined) {
  const resolved = paths?.map((path) => resolveActorPath(core, actorId, path));
  return requireEditor(core).diagnostics(resolved?.length ? resolved : undefined);
}

export function readEditorState(core: Coordinator) {
  return requireEditor(core).snapshot() ?? null;
}

export function skillProjectPath(core: Coordinator, actorId: string): string | undefined {
  const actor = core.actor(actorId);
  const rootId = actor.task?.rootId ?? core.conversation.workspace.activeRootId;
  return actor.metrics?.origin ?? core.conversation.workspace.folders.find((folder) => folder.id === rootId)?.path;
}
