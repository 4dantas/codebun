import { createHash } from "node:crypto";
import { approvedRecipe } from "../../../../src/adapters/workspace/project-recipe";
import { classifyOutcome } from "../../../../src/domain/models/outcomes";
import { recordReviewResult } from "../../../../src/application/delegation-review";
import { t } from "../../../../src/i18n/core";
import { canRecoverTask, type Task } from "../../../../src/domain/types";
import type { DesktopSession } from "../ports/session-port";
import { executionPolicy, listMachines } from "./preferences";
import { applyIsolatedPatch, snapshotFiles } from "./project";
import { retrieveRemoteReply } from "./transport";

const restoring = new WeakSet<DesktopSession>();
const recoveryTimeoutMs = 30_000;

export function projectDigest(files: Record<string, string>) {
  const digest = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    if (path.startsWith(".codebun-attachments/")) continue;
    digest.update(path).update("\0").update(files[path]).update("\0");
  }
  return digest.digest("hex");
}

const recoveryAccess = {
  machines: listMachines,
  retrieve: retrieveRemoteReply,
};

type Machine = ReturnType<typeof listMachines>[number];
type Policy = ReturnType<typeof executionPolicy>;
type RecoveredReply = Awaited<ReturnType<typeof retrieveRemoteReply>>;

interface Recovery {
  core: DesktopSession;
  task: Task;
  access: typeof recoveryAccess;
  signal: AbortSignal;
}

function isSessionUnavailable(core: DesktopSession, task: Task) {
  const isBusy = core.closing || core.switching || core.main.busy;
  return isBusy || core.taskList.get(task.id) !== task;
}

function canStillRecoverOn(task: Task, machine: Machine, policy: Policy) {
  if (machine.kind === "virtual") return false;
  if (task.recoveryTarget !== (machine.address ?? machine.id)) return false;
  if (machine.kind !== "ssh") return !task.sshDirectory;
  return policy.internet && policy.credentials;
}

function isEnabledTarget(
  target: string | undefined,
  policy: Policy,
): target is string {
  return !!target && policy.remoteTargets.includes(target);
}

function validateTarget({ core, task, access }: Recovery) {
  const target = task.executionTarget;
  const machine = access.machines().find((machine) => machine.id === target);
  const policy = executionPolicy(core);
  if (
    isSessionUnavailable(core, task) ||
    !isEnabledTarget(target, policy) ||
    !machine ||
    !canStillRecoverOn(task, machine, policy)
  )
    throw new Error(t("execution.targetChanged"));
  return target;
}

function requireRecoverableTask(core: DesktopSession, id: string) {
  const task = core.taskList.get(id);
  const isUnavailable = restoring.has(core) || core.actors.get(id)?.busy;
  if (isUnavailable || !task || !canRecoverTask(task) || !task.recoveryId)
    throw new Error(t("execution.lostReply"));
  return task;
}

export async function recoverDelivery(
  core: DesktopSession,
  id: string,
  access = recoveryAccess,
) {
  const task = requireRecoverableTask(core, id);
  restoring.add(core);
  const signal = AbortSignal.timeout(recoveryTimeoutMs);
  const recovery = { core, task, access, signal };
  try {
    const reply = await access.retrieve(
      validateTarget(recovery),
      task.recoveryId!,
      signal,
    );
    if (task.editing && !task.sshDirectory)
      await restoreChanges(recovery, reply);
    else if (reply.patch) throw new Error(t("execution.projectChanged"));
    validateTarget(recovery);
    completeRecoveredTask(core, task, reply.text);
    if (core.reviewDeliveries && task.changeSet?.patch)
      await core.requestReview({ taskId: id });
  } finally {
    restoring.delete(core);
  }
}

function requireRecipeChecks(
  core: DesktopSession,
  originRoot: string,
  reply: RecoveredReply,
) {
  const recipe = approvedRecipe(core.store, originRoot);
  const expected = recipe?.verify.map((command) => command.join(" "));
  if (!expected) return;
  const didRunRecipe =
    reply.checks?.length === expected.length &&
    expected.every(
      (command, index) => reply.checks?.[index]?.command === command,
    );
  if (!didRunRecipe) throw new Error(t("execution.recipeFailed"));
}

async function restoreChanges(recovery: Recovery, reply: RecoveredReply) {
  const { core, task, signal } = recovery;
  const change = task.changeSet;
  if (!change || change.status !== "pending")
    throw new Error(t("execution.targetChanged"));
  requireRecipeChecks(core, change.originRoot, reply);
  const snapshot = await snapshotFiles(change.executionRoot, signal, {
    editing: true,
    origin: change.originRoot,
  });
  if (!snapshot || projectDigest(snapshot.files) !== task.recoveryDigest)
    throw new Error(t("execution.projectChanged"));
  validateTarget(recovery);
  if (reply.patch)
    await applyIsolatedPatch(
      change.executionRoot,
      snapshot.files,
      reply.patch,
      signal,
    );
  task.changeSet = await core.changes.finish(change, { runActions: false });
  task.remoteChecks = reply.checks;
}

function completeRecoveredTask(core: DesktopSession, task: Task, text: string) {
  task.state = "completed";
  task.infrastructureFailure = undefined;
  delete task.recoveryId;
  delete task.recoveryTarget;
  delete task.recoveryDigest;
  task.result = text;
  task.error = undefined;
  task.completedAt = new Date().toISOString();
  task.placementReason = "recovered";
  recordReviewResult(task, { text, status: "completed" });
  task.outcome = classifyOutcome({ task, now: task.completedAt });
  core.saveTask(task);
  core.notify();
}
