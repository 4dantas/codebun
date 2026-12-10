import type { Handlers } from "../api/host";
import type { Requests } from "./shared";
import type { GitSession } from "./session";

export function createRemoteHandlers({
  guards,
  commands,
  queries,
  runMutation,
}: GitSession) {
  const { fail, requireText, requirePullRequestNumber } = guards;
  const { git, gh } = commands;
  const syncArgs = {
    fetch: ["fetch", "--progress"],
    pull: ["pull", "--ff-only", "--progress"],
    push: ["push", "--progress"],
  };

  return {
    remote: ({ action }) =>
      runMutation(action, async () => {
        if (!Object.hasOwn(syncArgs, action)) return fail("invalidAction");
        return git(syncArgs[action], undefined, { progress: true });
      }),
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
      return JSON.parse(await gh(args, [0, 1, 8]));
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
        ]);
        return output.trim();
      }),
  } satisfies Partial<Handlers<Requests>>;
}
