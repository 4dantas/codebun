import { t } from "../../i18n/core";
import type { EventSink, PermissionAnswer, Question } from "../../domain/types";
import {
  formContent,
  schemaChoices,
  type FormField,
} from "./codex-elicitation-fields";

interface ElicitationForm {
  fields?: FormField[];
  questions?: Question[];
}

function elicitationForm(params: any): ElicitationForm {
  const properties = params.requestedSchema?.properties;
  const fields =
    properties && typeof properties === "object" && !Array.isArray(properties)
      ? (Object.entries(properties) as FormField[])
      : undefined;
  const questions = fields?.map(([key, schema]) => ({
    question: schema.title ? `${key}: ${schema.title}` : key,
    options: schemaChoices(schema),
    suggestFirstOption: false,
  }));
  return { fields, questions };
}

function askElicitation(
  params: any,
  { questions }: ElicitationForm,
  sink: EventSink,
): Promise<PermissionAnswer> {
  return sink.ask({
    id: `codex:mcp:${params.elicitationId || crypto.randomUUID()}`,
    title: t("elicitation.title"),
    detail: [
      params.message || t("elicitation.form"),
      typeof params.url === "string" ? params.url : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
    questions,
  });
}

function isDeclined(
  params: any,
  { fields }: ElicitationForm,
  answer: PermissionAnswer,
) {
  if (!answer.allow) return true;
  if (fields?.length && params.mode !== "url") return false;
  return (
    typeof answer.text === "string" &&
    /^(no|false|n|não|nao)$/i.test(answer.text.trim())
  );
}

function acceptedElicitation(
  params: any,
  { fields, questions }: ElicitationForm,
  answer: PermissionAnswer,
  sink: EventSink,
) {
  if (params.mode === "url") return { action: "accept", content: null };
  if (!fields) return { action: "accept", content: { answer: answer.text } };
  try {
    const content = formContent(
      fields,
      questions!,
      params.requestedSchema.required,
      answer,
    );
    return { action: "accept", content };
  } catch {
    sink.emit({
      type: "notice",
      text: t("elicitation.mismatch"),
    });
    return { action: "cancel", content: null };
  }
}

export async function elicitMcp(params: any, sink: EventSink) {
  const form = elicitationForm(params);
  if (params.mode === "form" && form.fields?.length === 0)
    return { action: "accept", content: {} };
  const answer = await askElicitation(params, form, sink);
  if (isDeclined(params, form, answer))
    return { action: "decline", content: null };
  return acceptedElicitation(params, form, answer, sink);
}
