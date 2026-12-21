import { z } from "zod";
import type { EventSink, PermissionAnswer, SessionOptions } from "../../domain/types";
import { t } from "../../i18n/core";
import { elicitMcp } from "./codex-elicitation";

interface QuestionOption {
  id: string;
  label: string;
}

const OPTION_SEPARATOR = ", ";

export function parseJoinedLabels(joined: string, options: QuestionOption[]) {
  const longestLabelFirst = [...options].sort(
    (left, right) => String(right.label).length - String(left.label).length,
  );
  const selectedOptionIds: string[] = [];
  let remaining = joined;
  while (remaining) {
    const match = longestLabelFirst.find(
      (option) => remaining === option.label || remaining.startsWith(option.label + OPTION_SEPARATOR),
    );
    if (!match) break;
    selectedOptionIds.push(match.id);
    remaining = remaining.slice(String(match.label).length + OPTION_SEPARATOR.length);
  }
  return { selectedOptionIds, remaining };
}

export function canAskAntigravityQuestions(options: SessionOptions) {
  return !options.readOnly && !options.bridge?.env.CODEBUN_CONTROL_ROLE;
}

const optionSchema = z.object({ const: z.string(), title: z.string().optional() })
  .transform((option) => ({ id: option.const, label: option.title || option.const }));
const fieldSchema = z.object({ title: z.string().optional(), description: z.string().optional() });
const questionFields = z.record(
  z.string().regex(/^q\d+(_other)?$/),
  z.discriminatedUnion("type", [
    fieldSchema.extend({ type: z.literal("string").optional(), oneOf: z.array(optionSchema).optional() }),
    fieldSchema.extend({ type: z.literal("array"), items: z.object({ anyOf: z.array(optionSchema) }) }),
  ]),
);

function antigravityQuestions(properties: unknown) {
  const parsed = questionFields.safeParse(properties);
  if (!parsed.success) return [];
  const fields = parsed.data;
  const labels = new Set<string>();
  return Object.entries(fields).flatMap(([key, schema]) => {
    if (key.endsWith("_other")) return [];
    const multiple = schema.type === "array";
    const options = multiple ? schema.items.anyOf : schema.oneOf;
    const label = schema.title || schema.description || key;
    const question = labels.has(label) ? `${key}: ${label}` : label;
    labels.add(question);
    const allowsOtherAnswer = !options?.length || fields[`${key}_other`]?.type === "string";
    return [{
      key, options,
      question: { question, options: options?.map((option) => option.label), multiple, allowsOtherAnswer },
    }];
  });
}

function antigravityAnswers(
  fields: ReturnType<typeof antigravityQuestions>,
  answer: PermissionAnswer,
) {
  const content: Record<string, string | string[]> = {};
  for (const { key, question, options } of fields) {
    const text = answer.answers?.[question.question] ?? (fields.length === 1 ? answer.text : undefined);
    if (!text) return;
    if (!options?.length) {
      content[key] = text;
      continue;
    }
    const { selectedOptionIds, remaining } = parseJoinedLabels(text, options);
    if (!remaining && (question.multiple || selectedOptionIds.length === 1))
      content[key] = question.multiple ? selectedOptionIds : selectedOptionIds[0]!;
    else if (question.allowsOtherAnswer) content[`${key}_other`] = text;
    else return;
  }
  return content;
}

export async function elicitAntigravityQuestions(params: any, sink: EventSink, agentName: string) {
  if (params.mode !== "form") return elicitMcp(params, sink);
  const fields = antigravityQuestions(params.requestedSchema?.properties);
  if (!fields.length) return elicitMcp(params, sink);
  const answer = await sink.ask({
    id: `antigravity:question:${params.elicitationId || crypto.randomUUID()}`,
    title: t("adapter.question", { name: agentName }),
    detail: params.message || "",
    questions: fields.map((field) => field.question),
  });
  if (!answer.allow) return { action: "decline" };
  const content = antigravityAnswers(fields, answer);
  return content ? { action: "accept", content } : { action: "cancel" };
}
