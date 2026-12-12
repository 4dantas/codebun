import type { Actor } from "./actor";
import type { CoordinatorStore } from "../ports/persistence";
import type { Conversation, Permission, PermissionAnswer, Task } from "../domain/types";

export interface ApprovalsContext {
  readonly store: CoordinatorStore;
  readonly conversation: Conversation;
  readonly closing: boolean;
  readonly attendant: Actor | undefined;
  readonly decisions: Map<string, (answer: PermissionAnswer) => void>;
  permissions: Permission[];
  saveTask: (task: Task) => void;
  notify: () => void;
}

export function requestApproval(
  context: ApprovalsContext,
  actor: Actor,
  request: Omit<Permission, "actorId">,
): Promise<PermissionAnswer> {
  const permission: Permission = {
    ...request,
    id: `${actor.id}:${request.id}`,
    actorId: actor.id,
  };
  const record = (phase: "asked" | "answered", allow?: boolean) =>
    permission.kind !== "secret" && context.store.event(context.conversation.id, actor.id, "permission", {
      version: 2,
      id: permission.id,
      phase,
      allow,
      engine: actor.engine,
      projectId:
        actor.metrics?.projectId ?? context.conversation.workspace.activeRootId,
      isQuestion: !!request.questions?.length,
    });
  const setActorState = (state: "running" | "waiting") => {
    actor.state = state;
    if (actor.task) {
      actor.task.state = state;
      context.saveTask(actor.task);
    }
  };
  record("asked");
  if (context.closing || actor === context.attendant) {
    record("answered", false);
    return Promise.resolve({ allow: false });
  }
  return new Promise<PermissionAnswer>((resolve) => {
    context.decisions.set(permission.id, (answer) => {
      record("answered", answer.allow);
      if (permission.kind !== "secret") context.store.clearPending(permission.id);
      context.permissions = context.permissions.filter(
        (pending) => pending.id !== permission.id,
      );
      context.decisions.delete(permission.id);
      setActorState("running");
      resolve(answer);
      context.notify();
    });
    context.permissions.push(permission);
    if (permission.kind !== "secret") context.store.pending(context.conversation.id, permission);
    setActorState("waiting");
    context.notify();
  });
}
