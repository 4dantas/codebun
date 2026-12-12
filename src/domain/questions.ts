import { t } from "../i18n/core";
import type { Question } from "./types";

export const maxQuestions = 8;

export function normalizeQuestions(
  requested: Question[] | undefined,
): Question[] {
  const asked = Array.isArray(requested) ? requested : [];
  const questions = asked.slice(0, maxQuestions).map(normalizeQuestion);
  if (!questions.length) throw new Error(t("control.questionsRequired"));
  return questions;
}

function normalizeQuestion(raw: Question & { other?: boolean }): Question {
  const question = typeof raw?.question === "string" ? raw.question.trim() : "";
  if (!question) throw new Error(t("control.questionEmpty"));
  const options = Array.isArray(raw.options)
    ? raw.options.map((option) => String(option).trim()).filter(Boolean)
    : undefined;
  const descriptions =
    options?.length && Array.isArray(raw.descriptions)
      ? raw.descriptions.map((description) =>
          typeof description === "string"
            ? description.trim() || undefined
            : undefined,
        )
      : undefined;
  return {
    question,
    ...(typeof raw.header === "string" && raw.header.trim()
      ? { header: raw.header.trim() }
      : {}),
    ...(options?.length
      ? { options, ...(descriptions?.some(Boolean) ? { descriptions } : {}) }
      : {}),
    ...(raw.multiple ? { multiple: true } : {}),
    allowsOtherAnswer: raw.allowsOtherAnswer ?? raw.other ?? true,
  };
}
