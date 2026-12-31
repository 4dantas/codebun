import { projectDigest } from "./recovery";
import { t } from "../../../../src/i18n/core";
import {
  addAttachments,
  snapshotFiles,
  inspectSnapshot,
  type ProjectSnapshot,
} from "./project";
import { type IsolatedSession } from "./isolated-session";

export const chatOnlyInstructions =
  "The open folder has no Git repository. This isolated turn is read-only and has no project files. If the request requires file changes, explain that isolated editing requires opening a Git repository root.";

export const maxListedFiles = 50;

export function describeOmittedFiles(omitted: string[]) {
  if (!omitted.length) return undefined;
  const listed = omitted
    .slice(0, maxListedFiles)
    .map((path) => `- ${JSON.stringify(path)}`);
  const hidden = omitted.length - listed.length;
  return [
    "These new project files exist on the user's computer but were not copied because of their size or name. Say so if you need one of them:",
    ...listed,
    ...(hidden ? [`- and ${hidden} more`] : []),
  ].join("\n");
}

export const PATH_CONTINUATION = /^(?:[\w-]|\.\w)/;

export function describeAttachments(copies: Map<string, string | undefined>) {
  if (!copies.size) return undefined;
  return [
    "Files the user attached, with their path in this environment. Read them there and do not edit the copies:",
    ...[...copies].map(
      ([path, copy]) =>
        `- ${JSON.stringify(path)}: ${copy ? JSON.stringify(copy) : "not copied (missing, too large or protected)"}`,
    ),
  ].join("\n");
}

export function isCited(path: string, request: string) {
  return [path, JSON.stringify(path).slice(1, -1)].some((citation) => {
    for (
      let start = request.indexOf(citation);
      start >= 0;
      start = request.indexOf(citation, start + 1)
    )
      if (!PATH_CONTINUATION.test(request.slice(start + citation.length)))
        return true;
    return false;
  });
}

export async function prepareIsolatedWorkspace(
  session: IsolatedSession,
  request: string,
  signal: AbortSignal,
) {
  const { options } = session;
  const readOnly = !!options.readOnly || options.mode === "plan";
  if (options.canReadWorkspace === false)
    return { files: {}, omitted: [], readOnly, notes: [] };
  const snapshot = await snapshotFiles(options.cwd, signal, {
    editing: !readOnly,
    origin: options.originCwd,
  });
  const recipe = snapshot && session.recipe();
  const goalChecks =
    session.principal?.conversation.mode === "goal" &&
    session.principal.conversation.goal?.status === "active"
      ? (recipe?.goal?.checks ?? [])
      : [];

  const files = snapshot?.files ?? {};
  const cited = session.attachments().filter((path) => isCited(path, request));
  const copies = await addAttachments(files, cited, options.originCwd);
  if (snapshot)
    session.report(
      inspectSnapshot(snapshot, recipe?.files ?? [], request),
      snapshot.omitted,
    );
  return {
    files,
    omitted: snapshot?.omitted ?? [],
    readOnly: readOnly || !snapshot,
    recipe:
      recipe && !readOnly
        ? {
            tools: recipe.tools,
            prepare: recipe.prepare,
            verify: recipe.verify,
          }
        : undefined,
    goalChecks,
    notes: [
      snapshot ? describeOmittedFiles(snapshot.omitted) : chatOnlyInstructions,
      describeAttachments(copies),
    ],
  };
}

export async function requireUnchangedProject(
  session: IsolatedSession,
  verified: Pick<ProjectSnapshot, "files" | "omitted">,
  signal: AbortSignal,
) {
  const { options } = session;
  const current = await snapshotFiles(options.cwd, signal, {
    origin: options.originCwd,
  });
  const listOmitted = (omitted: string[]) =>
    JSON.stringify([...omitted].sort());
  if (
    !current ||
    projectDigest(current.files) !== projectDigest(verified.files) ||
    listOmitted(current.omitted) !== listOmitted(verified.omitted)
  )
    throw refusedCompletion(session, t("goal.projectChanged"));
}

export function refusedCompletion(session: IsolatedSession, reason: string) {
  const core = session.principal;
  const goal = core?.conversation.goal;
  if (core && goal) {
    goal.attempts = (goal.attempts ?? 0) + 1;
    core.store.saveConversation(core.conversation);
  }
  return new Error(reason);
}
