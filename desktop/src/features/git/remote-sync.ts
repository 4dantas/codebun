import { readTracking, readUpstream } from "./repository-state";
import type { GitSession } from "./session";
import type { Requests } from "./shared";
import { nonEmptyLines } from "./status-parsing";

const progress = { progress: true, env: { GIT_EDITOR: ":" } };

async function readConfig({ commands }: GitSession, key: string) {
  return (await commands.git(["config", "--get", key], [0, 1])).trim();
}

async function readConfiguredPushRemote(session: GitSession, ref: string) {
  const branch = ref.slice("refs/heads/".length);
  return (
    (await readConfig(session, `branch.${branch}.pushRemote`)) ||
    readConfig(session, "remote.pushDefault")
  );
}

async function findDefaultRemote({ commands, guards }: GitSession) {
  const remotes = nonEmptyLines(await commands.git(["remote"]));
  const remote = remotes.length === 1 ? remotes[0] : remotes.find((name) => name === "origin");
  if (!remote) return guards.fail(remotes.length ? "publishAmbiguousRemote" : "publishNoRemote");
  return remote;
}

const isNamedRemote = (remote?: string) => Boolean(remote) && remote !== ".";

async function pushBranch(session: GitSession) {
  const { commands, guards } = session;
  const ref = (await commands.git(["symbolic-ref", "--quiet", "HEAD"], [0, 1])).trim();
  if (!ref.startsWith("refs/heads/")) return guards.fail("detachedBranch");
  const format = "--format=%(upstream:remotename)%00%(upstream:remoteref)";
  const [upstreamRemote, upstreamRef] = (await commands.git(["for-each-ref", format, "--", ref])).trimEnd().split("\0");
  const pushRemote = await readConfiguredPushRemote(session, ref);
  const remote = pushRemote ||
    (isNamedRemote(upstreamRemote) ? upstreamRemote! : await findDefaultRemote(session));
  const keepsUpstream = pushRemote ? Boolean(await readUpstream(commands)) : upstreamRef === ref;
  return commands.git(["push", "--no-force", "--no-mirror", "--progress",
    ...(keepsUpstream ? [] : ["--set-upstream"]), "--", remote, `${ref}:${ref}`,
  ], undefined, progress);
}

async function pullFastForward({ commands, guards }: GitSession) {
  try {
    return await commands.git(["pull", "--ff-only", "--progress"], undefined, progress);
  } catch (error) {
    const tracking = await readTracking(commands);
    if (tracking?.ahead && tracking.behind) return { warning: guards.messages().divergedBranches };
    throw error;
  }
}

const transferArgs = {
  fetch: ["fetch", "--progress"],
  merge: ["pull", "--no-rebase", "--ff", "--progress"],
  rebase: ["-c", "pull.ff=true", "pull", "--rebase", "--progress"],
};

async function syncWithRemote(session: GitSession, action: Requests["remote"]["input"]["action"]) {
  switch (action) {
    case "fetch":
    case "merge":
    case "rebase": return session.commands.git(transferArgs[action], undefined, progress);
    case "pull": return pullFastForward(session);
    case "publish":
    case "push": return pushBranch(session);
    default: return session.guards.fail("invalidAction");
  }
}

export function createRemoteSync(session: GitSession) {
  return ({ action }: Requests["remote"]["input"]) =>
    session.runMutation(action, () => syncWithRemote(session, action));
}
