import type { PermissionAnswer } from "../../domain/types";

export function schemaChoices(schema: any): string[] | undefined {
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
const isOutside = (size: number, minimum: unknown, maximum: unknown) =>
  isBelow(size, minimum) || isAbove(size, maximum);

function parseBooleanAnswer(rawAnswer: string) {
  if (/^(true|yes|sim)$/i.test(rawAnswer)) return true;
  if (/^(false|no|não|nao)$/i.test(rawAnswer)) return false;
  return rawAnswer;
}

const parseNumberAnswer = (rawAnswer: string) =>
  rawAnswer.trim() ? Number(rawAnswer) : rawAnswer;

function parseArrayAnswer(rawAnswer: string): unknown {
  try {
    return JSON.parse(rawAnswer);
  } catch {
    throw new Error("Invalid array");
  }
}

const textAnswerParsers: Record<string, (rawAnswer: string) => unknown> = {
  boolean: parseBooleanAnswer,
  number: parseNumberAnswer,
  integer: parseNumberAnswer,
  array: parseArrayAnswer,
};

function parseTextAnswer(schema: any, rawAnswer: unknown): unknown {
  if (typeof rawAnswer !== "string") return rawAnswer;
  const parse = textAnswerParsers[schema.type];
  return parse ? parse(rawAnswer) : rawAnswer;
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
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid number");
  const isFractionalInteger =
    schema.type === "integer" && !Number.isInteger(value);
  if (isFractionalInteger || isOutside(value, schema.minimum, schema.maximum))
    throw new Error("Invalid number");
}

function assertValidString(schema: any, value: unknown) {
  if (
    typeof value !== "string" ||
    isOutside(value.length, schema.minLength, schema.maxLength)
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
  if (isOutside(value.length, schema.minItems, schema.maxItems))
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

export type FormField = [string, any];

function jsonObjectAnswer(text: string | undefined) {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {}
  return undefined;
}

export function formContent(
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
