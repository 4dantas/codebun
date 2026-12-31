import { randomUUID } from "node:crypto";
import { normalizeQuestions } from "../domain/questions";
import type { Permission, PermissionAnswer, Question } from "../domain/types";
import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { requestApproval } from "./approvals";
import type { Coordinator } from "./coordinator";
import { approvalsContext } from "./coordinator-contexts";

function askOnBehalf(
  coordinator: Coordinator,
  actor: Actor,
  request: Omit<Permission, "actorId">,
): Promise<PermissionAnswer> {
  if (actor === coordinator.main) coordinator.turnHadSignal = true;
  return requestApproval(approvalsContext(coordinator), actor, request);
}

export async function askUser(
  coordinator: Coordinator,
  actorId: string,
  input: { title?: string; detail?: string; questions: Question[] },
) {
  const actor = coordinator.requireActor(actorId);
  const questions = normalizeQuestions(input?.questions);
  const title =
    (typeof input.title === "string" && input.title.trim()) ||
    questions[0]!.header ||
    questions[0]!.question.slice(0, 80);
  const detail = typeof input.detail === "string" ? input.detail.trim() : "";
  const answer = await askOnBehalf(coordinator, actor, { id: randomUUID(), title, detail, questions });
  return {
    answered: answer.allow,
    answers: answer.answers ?? {},
    ...(answer.notes ? { notes: answer.notes } : {}),
    ...(answer.text ? { text: answer.text } : {}),
  };
}

export async function requestSecret(
  coordinator: Coordinator,
  actorId: string,
  request: { label: string; purpose?: string },
) {
  const actor = coordinator.requireActor(actorId);
  const answer = await askOnBehalf(coordinator, actor, {
    id: randomUUID(),
    kind: "secret",
    title: t("mcp.secretRequestTitle"),
    detail: request.purpose ?? "",
    questions: [{ question: request.label }],
  });
  if (!answer.allow) throw new Error(t("mcp.secretCancelled"));
  return requireSecret(answer.secret);
}

function requireSecret(secret: unknown): string {
  if (typeof secret !== "string" || !secret.trim() || /[\r\n]/.test(secret))
    throw new Error(t("mcp.secretRequired"));
  return secret;
}
