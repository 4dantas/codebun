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

function validateTarget(
  core: DesktopSession,
  task: Task,
  access: typeof recoveryAccess,
) {
  const target = task.executionTarget;
  const machine = access.machines().find((machine) => machine.id === target);
  const policy = executionPolicy(core);
  if (
    core.closing ||
    core.switching ||
    core.main.busy ||
    core.taskList.get(task.id) !== task ||
    !target ||
    !policy.remoteTargets.includes(target) ||
    !machine ||
    machine.kind === "virtual" ||
    (task.sshDirectory && machine.kind !== "ssh") ||
    task.recoveryTarget !== (machine.address ?? machine.id) ||
    (machine.kind === "ssh" && (!policy.internet || !policy.credentials))
  )
    throw new Error(t("execution.targetChanged"));
  return target;
}

export async function recoverDelivery(
  core: DesktopSession,
  id: string,
  access = recoveryAccess,
) {
  const task = core.taskList.get(id);
  if (
    restoring.has(core) ||
    !task ||
    !canRecoverTask(task) ||
    !task.recoveryId ||
    core.actors.get(id)?.busy
  )
    throw new Error(t("execution.lostReply"));
  restoring.add(core);
  const signal = AbortSignal.timeout(recoveryTimeoutMs);
  try {
    const reply = await access.retrieve(
      validateTarget(core, task, access),
      task.recoveryId,
      signal,
    );
    const change = task.changeSet;
    if (task.editing && !task.sshDirectory) {
      if (!change || change.status !== "pending")
        throw new Error(t("execution.targetChanged"));
      const recipe = approvedRecipe(core.store, change.originRoot);
      const expected = recipe?.verify.map((command) => command.join(" "));
      if (
        expected &&
        (reply.checks?.length !== expected.length ||
          expected.some(
            (command, index) => reply.checks?.[index]?.command !== command,
          ))
      )
        throw new Error(t("execution.recipeFailed"));
      const snapshot = await snapshotFiles(change.executionRoot, signal, {
        editing: true,
        origin: change.originRoot,
      });
      if (!snapshot || projectDigest(snapshot.files) !== task.recoveryDigest)
        throw new Error(t("execution.projectChanged"));
      validateTarget(core, task, access);
      if (reply.patch)
        await applyIsolatedPatch(
          change.executionRoot,
          snapshot.files,
          reply.patch,
          signal,
        );
      task.changeSet = await core.changes.finish(change, { runActions: false });
      task.remoteChecks = reply.checks;
    } else if (reply.patch) throw new Error(t("execution.projectChanged"));
    validateTarget(core, task, access);
    task.state = "completed";
    task.infrastructureFailure = undefined;
    delete task.recoveryId;
    delete task.recoveryTarget;
    delete task.recoveryDigest;
    task.result = reply.text;
    task.error = undefined;
    task.completedAt = new Date().toISOString();
    task.placementReason = "recovered";
    recordReviewResult(task, { text: reply.text, status: "completed" });
    task.outcome = classifyOutcome({ task, now: task.completedAt });
    core.saveTask(task);
    core.notify();
    if (core.reviewDeliveries && task.changeSet?.patch)
      await core.requestReview({ taskId: id });
  } finally {
    restoring.delete(core);
  }
}
