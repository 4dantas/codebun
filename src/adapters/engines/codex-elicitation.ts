import { t } from "../../i18n/core";
import type { EventSink, PermissionAnswer } from "../../domain/types";

function schemaChoices(schema: any): string[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum.map(String);
  if (Array.isArray(schema.oneOf))
    return schema.oneOf.map((choice: any) => choice.title || choice.const);
  if (schema.type === "boolean") return ["true", "false"];
}
const supportedFieldTypes = ["string", "boolean", "number", "integer", "array"];
const isNumericType = (type: string) => ["number", "integer"].includes(type);
const isBelow = (size: number, minimum: unknown) =>
  typeof minimum === "number" && size < minimum;
const isAbove = (size: number, maximum: unknown) =>
  typeof maximum === "number" && size > maximum;

function parseTextAnswer(schema: any, rawAnswer: unknown): unknown {
  if (typeof rawAnswer !== "string") return rawAnswer;
  if (schema.type === "boolean") {
    if (/^(true|yes|sim)$/i.test(rawAnswer)) return true;
    if (/^(false|no|não|nao)$/i.test(rawAnswer)) return false;
  }
  if (isNumericType(schema.type) && rawAnswer.trim()) return Number(rawAnswer);
  if (schema.type === "array") {
    try {
      return JSON.parse(rawAnswer);
    } catch {
      throw new Error("Invalid array");
    }
  }
  return rawAnswer;
}

function resolveChoice(schema: any, answered: unknown) {
  let value = answered;
  if (Array.isArray(schema.oneOf)) {
    const choice = schema.oneOf.find(
      (candidate: any) =>
        candidate.title === value || candidate.const === value,
    );
    if (!choice) throw new Error("Invalid choice");
    value = choice.const;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    throw new Error("Invalid choice");
  return value;
}

function assertValidNumber(schema: any, value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (schema.type === "integer" && !Number.isInteger(value)) ||
    isBelow(value, schema.minimum) ||
    isAbove(value, schema.maximum)
  )
    throw new Error("Invalid number");
}

function assertValidString(schema: any, value: unknown) {
  if (
    typeof value !== "string" ||
    isBelow(value.length, schema.minLength) ||
    isAbove(value.length, schema.maxLength)
  )
    throw new Error("Invalid string");
}

function assertValidArray(schema: any, value: unknown) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error("Invalid array");
  const allowed =
    schema.items?.enum ||
    schema.items?.anyOf?.map((candidate: any) => candidate.const);
  if (allowed && value.some((item) => !allowed.includes(item)))
    throw new Error("Invalid choice");
  if (
    isBelow(value.length, schema.minItems) ||
    isAbove(value.length, schema.maxItems)
  )
    throw new Error("Invalid array length");
}

function fieldValue(schema: any, rawAnswer: unknown): unknown {
  if (!supportedFieldTypes.includes(schema.type))
    throw new Error("Unsupported form field");
  const value = resolveChoice(schema, parseTextAnswer(schema, rawAnswer));
  if (schema.type === "boolean" && typeof value !== "boolean")
    throw new Error("Invalid boolean");
  if (isNumericType(schema.type)) assertValidNumber(schema, value);
  if (schema.type === "string") assertValidString(schema, value);
  if (schema.type === "array") assertValidArray(schema, value);
  return value;
}

type FormField = [string, any];

function jsonObjectAnswer(text: string | undefined) {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {}
  return undefined;
}

function formContent(
  fields: FormField[],
  questions: { question: string }[],
  requiredKeys: string[] | undefined,
  answer: PermissionAnswer,
) {
  const textObject = jsonObjectAnswer(answer.text);
  const content: Record<string, unknown> = Object.create(null);
  for (let index = 0; index < fields.length; index++) {
    const [key, schema] = fields[index]!;
    const rawAnswer =
      textObject?.[key] ??
      answer.answers?.[key] ??
      answer.answers?.[questions[index]!.question] ??
      (fields.length === 1 ? answer.text : undefined);
    if (rawAnswer === undefined || rawAnswer === "") {
      if (requiredKeys?.includes(key))
        throw new Error("Missing required value");
      continue;
    }
    content[key] = fieldValue(schema, rawAnswer);
  }
  return content;
}

export async function elicitMcp(params: any, sink: EventSink) {
  const properties = params.requestedSchema?.properties;
  const fields =
    properties && typeof properties === "object" && !Array.isArray(properties)
      ? (Object.entries(properties) as FormField[])
      : undefined;
  if (params.mode === "form" && fields?.length === 0)
    return { action: "accept", content: {} };
  const questions = fields?.map(([key, schema]) => ({
    question: schema.title ? `${key}: ${schema.title}` : key,
    options: schemaChoices(schema),
  }));
  const answer: PermissionAnswer = await sink.ask({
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
  const explicitNo =
    typeof answer.text === "string" &&
    /^(no|false|n|não|nao)$/i.test(answer.text.trim());
  if (
    !answer.allow ||
    ((!fields?.length || params.mode === "url") && explicitNo)
  )
    return { action: "decline", content: null };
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
