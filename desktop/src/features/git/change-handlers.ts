import type { Handlers } from "../api/host";
import type { Requests } from "./shared";
import type { GitSession } from "./session";
import { prepareDiscard } from "./discard-file";
import { hasConflictMarkers } from "./conflict-markers";
import { applyHunk, changeFile } from "./file-changes";
import { commitStagedChanges } from "./commit-changes";

export function createChangeHandlers(session: GitSession) {
  const { commands, queries, runMutation } = session;
  const { requireSelectedChange, requireDiff } = queries;

  return {
    diff: ({ path, staged }) => requireDiff(path, staged),
    prepareStage: async ({ path }) => hasConflictMarkers(commands, await requireSelectedChange(path)),
    prepareDiscard: async ({ path }) => {
      const { expected, isUntracked } = await prepareDiscard(session, await requireSelectedChange(path));
      return { expected, isUntracked };
    },
    change: (input) => runMutation(input.action, () => changeFile(session, input)),
    hunk: (input) =>
      runMutation(input.staged ? "unstage" : "stage", () => applyHunk(session, input)),
    commit: (input) => runMutation("commit", () => commitStagedChanges(session, input)),
  } satisfies Partial<Handlers<Requests>>;
}
