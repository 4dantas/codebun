import { remoteAction } from "./principal";
import { checkKind } from "../../../../src/domain/models/outcomes";
import { t } from "../../../../src/i18n/core";
import { providerEngine } from "../../../../src/domain/types";
import type { TurnResult } from "../../../../src/domain/types";
import { applyIsolatedPatch } from "./project";
import { dispatchDirectoryTask } from "../machines/directory-task";
import { prepareIsolatedWorkspace, requireUnchangedProject, refusedCompletion } from "./isolated-workspace";
import { type Dispatcher, type IsolatedSession } from "./isolated-session";

interface IsolatedTurn {
  dispatch: Dispatcher;
  signal: AbortSignal;
  nonce?: string;
}

type ExecutionChecks = import("./job").ExecutionReply["checks"];
type IsolatedWorkspace = Awaited<ReturnType<typeof prepareIsolatedWorkspace>>;
type IsolatedReply = Awaited<ReturnType<Dispatcher>>;
type IsolatedResult = TurnResult & { checks?: ExecutionChecks };

interface PreparedTurn {
  session: IsolatedSession;
  workspace: IsolatedWorkspace;
  signal: AbortSignal;
}

export async function executeTurn(
  session: IsolatedSession,
  prompt: string,
  turn: IsolatedTurn,
): Promise<IsolatedResult> {
  const { signal } = turn;
  if (session.sshDirectory)
    return workInSshDirectory(session, session.sshDirectory, prompt, signal);
  const request = [session.taskContext(), prompt].filter(Boolean).join("\n\n");
  const workspace = await prepareIsolatedWorkspace(session, request, signal);
  session.checkPolicy();
  signal.throwIfAborted();
  const job = isolatedJob(session, workspace, request, turn.nonce);
  const reply = await dispatchWatched(session, job, turn);
  signal.throwIfAborted();
  return settleReply({ session, workspace, signal }, reply, turn.nonce);
}

function workInSshDirectory(
  session: IsolatedSession,
  directory: string,
  prompt: string,
  signal: AbortSignal,
) {
  const { engine, options, policy } = session;
  session.checkPolicy();
  return dispatchDirectoryTask(
    policy.target,
    {
      action: "workInDirectory",
      engine: providerEngine(engine),
      directory,
      prompt,
      readOnly: !!options.readOnly || options.mode === "plan",
      receipt: session.receipt({}),
    },
    signal,
  );
}

function isolatedJob(
  session: IsolatedSession,
  { files, readOnly, notes, recipe, goalChecks }: IsolatedWorkspace,
  request: string,
  nonce?: string,
) {
  const { engine, options, policy } = session;
  const { cpu, memoryMiB, diskGiB, internet, lan, credentials } = policy;
  const receipt = session.receipt(files);
  return {
    ...(receipt && { receipt }),
    ...(recipe && { recipe }),
    ...(nonce && recipe && goalChecks?.length
      ? { completion: { nonce, checks: goalChecks } }
      : {}),
    engine: providerEngine(engine),
    model: options.model,
    effort: options.effort,
    readOnly,
    files,
    prompt: [options.instructions, ...notes, request]
      .filter(Boolean)
      .join("\n\n"),
    limits: { cpu, memoryMiB, diskGiB, internet, lan, credentials },
  };
}

async function dispatchWatched(
  session: IsolatedSession,
  job: ReturnType<typeof isolatedJob>,
  { dispatch, signal }: IsolatedTurn,
) {
  const { target } = session.policy;
  const screen = session.watch();
  try {
    return await dispatch(
      target,
      screen ? { ...job, displayId: screen.id } : job,
      signal,
    );
  } finally {
    screen?.close();
  }
}

async function settleReply(
  turn: PreparedTurn,
  reply: IsolatedReply,
  nonce?: string,
): Promise<IsolatedResult> {
  const { session, workspace } = turn;
  if (reply.usage) session.usage(reply.usage);
  const action = nonce ? remoteAction(reply.text, nonce) : undefined;
  const completing = action?.action === "complete";
  const refuse = (reason: string) =>
    completing ? refusedCompletion(session, reason) : new Error(reason);
  if (action && reply.patch) throw refuse(t("core.executionChanged"));
  if (workspace.recipe) {
    const ranGoalChecks =
      completing ||
      (action?.action === "invalid" && action.requested === "complete");
    const commands = expectedCommands(workspace, ranGoalChecks);
    if (!didRunCommands(reply.checks, commands))
      throw refuse(t("execution.recipeFailed"));
    reportRecipeChecks(session, reply.checks!);
    if (completing) await requirePassedCompletion(turn, reply.checks!, commands);
  } else if (reply.checks?.length) session.report(undefined, [], reply.checks);
  session.checkPolicy();
  if (reply.patch) await applyReplyPatch(turn, reply);
  const { goalChecks } = workspace;
  return {
    text: reply.text,
    status: "completed",
    ...(completing &&
      goalChecks?.length && {
        checks: reply.checks?.slice(-goalChecks.length),
      }),
  };
}

function expectedCommands(
  { recipe, goalChecks }: IsolatedWorkspace,
  ranGoalChecks: boolean,
) {
  const commands =
    ranGoalChecks && goalChecks
      ? recipe!.verify.concat(goalChecks)
      : recipe!.verify;
  return commands.map((command) => command.join(" "));
}

function didRunCommands(checks: ExecutionChecks, expected: string[]) {
  return (
    checks?.length === expected.length &&
    checks.every((check, index) => check.command === expected[index])
  );
}

function reportRecipeChecks(
  session: IsolatedSession,
  checks: NonNullable<ExecutionChecks>,
) {
  session.report(
    undefined,
    [],
    checks.map((check) => ({ ...check, kind: checkKind(check.command) })),
  );
}

async function requirePassedCompletion(
  { session, workspace, signal }: PreparedTurn,
  checks: NonNullable<ExecutionChecks>,
  commands: string[],
) {
  const failed = checks
    .slice(0, workspace.recipe!.verify.length)
    .find((check) => !check.passed);
  if (failed)
    throw refusedCompletion(
      session,
      t("goal.failedCheck", { command: failed.command }),
    );
  if (commands.length)
    await requireUnchangedProject(
      session,
      { files: workspace.files, omitted: workspace.omitted },
      signal,
    );
}

async function applyReplyPatch(
  { session, workspace, signal }: PreparedTurn,
  reply: IsolatedReply,
) {
  const { engine, options, principal } = session;
  if (workspace.readOnly) throw new Error("Editing is disabled for this task");
  await applyIsolatedPatch(options.cwd, workspace.files, reply.patch!, signal);
  const failedCommands =
    reply.checks
      ?.filter((check) => !check.passed)
      .map((check) => check.command) ?? [];
  if (principal && failedCommands.length)
    principal.log(
      principal.main,
      t("execution.checksFailed", { commands: failedCommands.join(", ") }),
      "system",
      engine,
    );
}
