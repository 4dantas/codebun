import type { Handlers } from "../api/host";
import type { Requests } from "./shared";
import type { GitSession } from "./session";
import { createRemoteSync } from "./remote-sync";

export function createRemoteHandlers(session: GitSession) {
  const { guards, commands, queries, runMutation } = session;
  const { fail, requireText, requirePullRequestNumber } = guards;
  const { gh } = commands;

  return {
    remote: createRemoteSync(session),
    prs: async () => {
      const fields = "number,title,url,headRefName,baseRefName";
      return JSON.parse(
        await gh(["pr", "list", "--limit", "50", "--json", fields]),
      );
    },
    checks: async ({ number }) => {
      const args = [
        "pr",
        "checks",
        requirePullRequestNumber(number),
        "--json",
        "name,state,link",
      ];
      try {
        return JSON.parse(await gh(args, [0, 1, 8], { requireOutput: true }));
      } catch (error) {
        if (error instanceof Error && error.message.includes("no checks reported"))
          return [];
        throw error;
      }
    },
    createPr: ({ title, body, base }) =>
      runMutation("createPr", async () => {
        const baseBranch = await queries.requireValidBranch(base);
        const output = await gh([
          "pr",
          "create",
          "--title",
          requireText(title),
          "--body",
          typeof body === "string" ? body : "",
          "--base",
          baseBranch,
        ]).catch((error: unknown) => {
          if (error instanceof Error && error.message.includes("must first push")) return fail("pullRequestNeedsPublishedBranch");
          throw error;
        });
        return output.trim();
      }),
  } satisfies Partial<Handlers<Requests>>;
}
