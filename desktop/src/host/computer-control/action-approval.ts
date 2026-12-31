import { t } from "../../../../src/i18n/core";
import type { Permission } from "../../../../src/domain/types";
import { normalizeKeyCombination, type CriticalReason } from "../../../../src/domain/computer-control/critical-actions";
import type { ComputerInput, ForeseenInput } from "../../../../src/domain/computer-control/types";

export type ApprovalText = Pick<Permission, "title" | "detail" | "operation">;

type DescribedInput = ComputerInput | ForeseenInput;

export interface CriticalStep {
  input: DescribedInput;
  reason: CriticalReason;
}

const VISIBLE_SECRET_CHARACTERS = 2;
const MAX_STEP_DETAIL_LENGTH = 80;

function maskSecret(text: string) {
  if (text.length <= VISIBLE_SECRET_CHARACTERS * 2) return "••••";
  return `${text.slice(0, VISIBLE_SECRET_CHARACTERS)}…${text.slice(-VISIBLE_SECRET_CHARACTERS)}`;
}

function titleOf(input: DescribedInput) {
  switch (input.type) {
    case "click": {
      const title = t("computer.clickTitle", { target: input.target });
      return "count" in input && input.count > 1 ? `${title} ×${input.count}` : title;
    }
    case "drag":
      return t("computer.dragTitle", { target: input.target });
    case "scroll":
      return t("computer.scrollTitle", { target: input.target });
    case "key":
      return t("computer.keyTitle", { keys: input.keys });
    case "text":
      return t("computer.textTitle");
  }
}

export function describeInput(input: ComputerInput, reason: CriticalReason): ApprovalText {
  const typed = input.type === "text"
    ? { operation: { command: reason === "secret" ? maskSecret(input.text) : input.text } }
    : {};
  return {
    title: titleOf(input),
    detail: `${input.purpose}\n${t(`computer.reason.${reason}`)}`,
    ...typed,
  };
}

function singleLine(label: string) {
  return label.replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
}

function describeTarget(input: DescribedInput, sharesDesktop: boolean) {
  const title = singleLine(titleOf(input));
  if (input.type === "text" || input.type === "key")
    return sharesDesktop && input.target ? `${title} · ${JSON.stringify(singleLine(input.target))}` : title;
  if (input.type !== "click" || !("button" in input) || input.button === "left") return title;
  return `${title} · ${t(`computer.button.${input.button}`)}`;
}

export function describeSequence(first: ComputerInput, steps: CriticalStep[], sharesDesktop: boolean): ApprovalText {
  const actions = steps.map(({ input }, index) => `${index + 1}. ${describeTarget(input, sharesDesktop)}`);
  const purpose = singleLine(`${first.context} · ${first.purpose}`);
  const typed = steps.flatMap(({ input, reason }, index) => {
    if (input.type !== "text") return [];
    const text = reason === "secret" ? maskSecret(input.text) : input.text;
    return [`${index + 1}. ${JSON.stringify(text)}`];
  });
  const reasons = new Set(steps.map(({ reason }) => t(`computer.reason.${reason}`)));
  return {
    title: t("computer.sequenceTitle", { count: steps.length }),
    detail: [...actions, purpose, [...reasons].join(" ")].join("\n"),
    ...(typed.length ? { operation: { command: typed.join("\n") } } : {}),
  };
}

export function describeActivation(purpose: string): ApprovalText {
  return { title: t("computer.askTitle"), detail: t("computer.askDetail", { purpose }) };
}

export function stepDetail(input: ComputerInput, reason?: CriticalReason) {
  if (input.type === "key") return input.keys;
  if (input.type !== "text") return input.target;
  if (reason === "secret") return maskSecret(input.text);
  const firstLine = input.text.trim().split("\n")[0]!;
  return firstLine.length > MAX_STEP_DETAIL_LENGTH ? `${firstLine.slice(0, MAX_STEP_DETAIL_LENGTH)}…` : firstLine;
}

export function actionSignature(input: DescribedInput) {
  if (input.type === "text") return `text:${input.text}`;
  if (input.type === "key") return `key:${normalizeKeyCombination(input.keys)}`;
  return `${input.type}:${input.target.toLowerCase()}`;
}
