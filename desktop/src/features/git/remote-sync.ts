import { readTracking, readUpstream } from "./repository-state";
import type { GitSession } from "./session";
import type { Requests } from "./shared";
import { nonEmptyLines } from "./status-parsing";

export function createRemoteSync({ commands, guards, runMutation }: GitSession) {
  const { git } = commands;
  const { fail, messages } = guards;
  const progress = { progress: true, env: { GIT_EDITOR: ":" } };

  const readConfig = async (key: string) =>
    (await git(["config", "--get", key], [0, 1])).trim();

  const readConfiguredPushRemote = async (ref: string) =>
    (await readConfig(`branch.${ref.slice("refs/heads/".length)}.pushRemote`)) ||
    readConfig("remote.pushDefault");

  const findDefaultRemote = async () => {
    const remotes = nonEmptyLines(await git(["remote"]));
    const remote = remotes.length === 1 ? remotes[0] : remotes.find((name) => name === "origin");
    if (!remote) return fail(remotes.length ? "publishAmbiguousRemote" : "publishNoRemote");
    return remote;
  };

  const pushBranch = async () => {
    const ref = (await git(["symbolic-ref", "--quiet", "HEAD"], [0, 1])).trim();
    if (!ref.startsWith("refs/heads/")) return fail("detachedBranch");
    const format = "--format=%(upstream:remotename)%00%(upstream:remoteref)";
    const [upstreamRemote, upstreamRef] = (await git(["for-each-ref", format, "--", ref])).trimEnd().split("\0");
    const pushRemote = await readConfiguredPushRemote(ref);
    const remote = pushRemote ||
      (upstreamRemote && upstreamRemote !== "." ? upstreamRemote : await findDefaultRemote());
    const keepsUpstream = pushRemote ? Boolean(await readUpstream(commands)) : upstreamRef === ref;
    return git(["push", "--no-force", "--no-mirror", "--progress",
      ...(keepsUpstream ? [] : ["--set-upstream"]), "--", remote, `${ref}:${ref}`,
    ], undefined, progress);
  };

  const pullFastForward = async () => {
    try {
      return await git(["pull", "--ff-only", "--progress"], undefined, progress);
    } catch (error) {
      const tracking = await readTracking(commands);
      if (tracking?.ahead && tracking.behind) return { warning: messages().divergedBranches };
      throw error;
    }
  };

  return ({ action }: Requests["remote"]["input"]) => runMutation(action, async () => {
    switch (action) {
      case "fetch": return git(["fetch", "--progress"], undefined, progress);
      case "pull": return pullFastForward();
      case "merge": return git(["pull", "--no-rebase", "--ff", "--progress"], undefined, progress);
      case "rebase": return git(["-c", "pull.ff=true", "pull", "--rebase", "--progress"], undefined, progress);
      case "publish":
      case "push": return pushBranch();
      default: return fail("invalidAction");
    }
  });
}
