import type { HostContext } from "../api/host";
import type { Notices } from "./shared";
import type { Guards } from "./guards";
import type { Commands } from "./commands";
import type { Queries } from "./queries";

export interface GitSession {
  context: HostContext<Notices>;
  guards: Guards;
  commands: Commands;
  queries: Queries;
  runMutation: <T>(
    action: string,
    work: () => Promise<T>,
    announce?: boolean,
  ) => Promise<T>;
}

export function createMutationRunner(
  context: HostContext<Notices>,
  { fail }: Guards,
  { cwd, root, overview }: Commands,
): GitSession["runMutation"] {
  let busy = false;
  return async (action, work, announce = true) => {
    if (busy) fail("busy");
    overview.invalidate();
    busy = true;
    const announceProgress = (state: Notices["progress"]["state"]) => {
      if (announce) context.emit("progress", { root: cwd(), action, state });
    };
    announceProgress("running");
    try {
      const result = await work();
      announceProgress("complete");
      return result;
    } catch (error) {
      announceProgress("failed");
      throw error;
    } finally {
      overview.invalidate();
      busy = false;
      if (announce)
        context.emit("repositoryChanged", {
          root: await root().catch(() => cwd()),
        });
    }
  };
}

export const availableFolders = (context: HostContext<Notices>) =>
  context.workspace().folders.filter((folder) => folder.available);
