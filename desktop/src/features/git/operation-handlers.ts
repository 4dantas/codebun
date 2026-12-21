import type { Handlers } from "../api/host";
import { readOperation } from "./repository-state";
import type { GitSession } from "./session";
import type { Requests } from "./shared";

export function createOperationHandlers({ commands, guards, queries, runMutation }: GitSession) {
  return {
    init: () => runMutation("init", () => commands.exec(["git", "init", "--", commands.cwd()])),
    operation: ({ operation, action, confirmed }) =>
      runMutation(action, async () => {
        const current = await readOperation(commands);
        if (!current || current !== operation) return guards.fail("operationChanged");
        if (action === "abort") guards.requireConfirmation(confirmed);
        else if (action !== "continue") return guards.fail("invalidAction");
        else if ((await queries.changes()).some((change) => change.conflict))
          return guards.fail("commitConflict");
        return commands.git([current, `--${action}`], undefined, { env: { GIT_EDITOR: ":" } });
      }),
  } satisfies Partial<Handlers<Requests>>;
}
