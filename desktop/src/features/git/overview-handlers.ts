import type { Handlers, HostContext } from "../api/host";
import { branchContent, changesContent } from "./mention";
import { readAiSession } from "./ai";
import type { Repository, Requests } from "./shared";
import { readOperation, readTracking } from "./repository-state";
import type { GitSession } from "./session";

export function createOverviewHandlers({
  context,
  guards,
  commands,
  queries,
}: GitSession) {
  const { cwd, runInFolder, root, git, gh } = commands;
  const { head, changes, branchName, symbolicBranch } = queries;

  const describeRepository = async (
    folder: ReturnType<HostContext["workspace"]>["folders"][number],
  ): Promise<Repository> => {
    const entry = { rootId: folder.id, name: folder.name, path: folder.path };
    if (!folder.available)
      return { ...entry, error: guards.messages().folderUnavailable };
    try {
      return await runInFolder(folder.path, () => commands.overview.observe(folder.path, "summary", async () => ({
        ...entry,
        repository: await root(),
        branch: await branchName(),
        changes: (await changes()).length,
      })));
    } catch (error) {
      return {
        ...entry,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const probeGitHubCli = () =>
    gh(["--version"]).then(
      () => true,
      () => false,
    );

  return {
    repositoryMention: ({ kind }) => {
      if (kind !== "changes" && kind !== "branch")
        return guards.fail("invalidMention");
      const unquotedGit = (args: string[]) =>
        git(["-c", "core.quotepath=off", ...args]);
      return (kind === "changes" ? changesContent : branchContent)(unquotedGit);
    },
    repositories: () =>
      Promise.all(context.workspace().folders.map(describeRepository)),
    status: () => commands.overview.observe(cwd(), "status", async () => {
      const top = await commands.discoverRoot();
      if (!top) return null;
      const [branch, commit, files, hasGitHubCli, operation, tracking, symbolic] = await Promise.all([
        branchName(),
        head(),
        changes(),
        probeGitHubCli(),
        readOperation(commands),
        readTracking(commands),
        symbolicBranch(),
      ]);
      context.emit("branch", { root: cwd(), branch });
      return {
        root: top,
        branch,
        head: commit,
        changes: files,
        operation,
        tracking,
        canPublish: !tracking && Boolean(symbolic),
        hasGitHubCli,
        aiSession: readAiSession(context.preference(aiSessionKey(top)), top),
      };
    }),
  } satisfies Partial<Handlers<Requests>>;
}

export const aiSessionKey = (repository: string) => `ai:${repository}`;
