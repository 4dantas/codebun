import type { Handlers, FeatureService } from "../api/host";
import type { Notices, Requests } from "./shared";
import { createGuards } from "./guards";
import { createCommands } from "./commands";
import { createQueries } from "./queries";
import {
  type GitSession,
  createMutationRunner,
  availableFolders,
} from "./session";
import { createEditorHandlers } from "./editor-handlers";
import { createOverviewHandlers } from "./overview-handlers";
import { createAgentHandlers } from "./agent-handlers";
import { createChangeHandlers } from "./change-handlers";
import { createBranchHandlers } from "./branch-handlers";
import { createHistoryHandlers } from "./history-handlers";
import { createRemoteHandlers } from "./pull-request-handlers";

export {
  changedRanges,
  parseBlame,
  parseWorkingTreeStatus,
  splitHunks,
} from "./status-parsing";

import { createOperationHandlers } from "./operation-handlers";

const requestsWithoutRepositoryFolder = [
  "repositoryStatus",
  "repositoryRanges",
  "gitHeadText",
  "gitBlameLine",
  "repositories",
];

function routeToRequestFolder(
  { context, guards, commands }: GitSession,
  handlers: Handlers<Requests>,
) {
  const routed = Object.entries(handlers).map(([name, handler]) => [
    name,
    async (input: never) => {
      if (requestsWithoutRepositoryFolder.includes(name)) return handler(input);
      const rootId = (input as { rootId?: unknown } | undefined)?.rootId;
      const folder =
        rootId === undefined
          ? undefined
          : availableFolders(context).find(
              (candidate) => candidate.id === rootId,
            );
      if (rootId !== undefined && !folder)
        return guards.fail("projectUnavailable");
      return commands.runInFolder(folder?.path ?? context.root(), () =>
        handler(input),
      );
    },
  ]);
  return Object.fromEntries(routed) as Handlers<Requests>;
}

const service: FeatureService<Requests, Notices> = (context) => {
  const guards = createGuards(context);
  const commands = createCommands(context, guards);
  const session: GitSession = {
    context,
    guards,
    commands,
    queries: createQueries(context, guards, commands),
    runMutation: createMutationRunner(context, guards, commands),
  };
  return {
    handlers: routeToRequestFolder(session, {
      ...createEditorHandlers(session),
      ...createOverviewHandlers(session),
      ...createAgentHandlers(session),
      ...createChangeHandlers(session),
      ...createOperationHandlers(session),
      ...createBranchHandlers(session),
      ...createHistoryHandlers(session),
      ...createRemoteHandlers(session),
    }),
  };
};

export default service;
