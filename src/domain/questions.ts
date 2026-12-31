import { t } from "../i18n/core";
import { optionPreviewKinds, type OptionPreview, type PreviewItem, type Question } from "./types";

export const maxQuestions = 8;
export const optionInstructions =
  "For every question with options, put the option you recommend first and briefly explain why in its description. CodeBun marks it as recommended, so leave that tag out of the label.";
export const maxPreviewItems = 40;
export const maxPreviewContentLength = 100_000;
export const calendarDatePattern = /^\d{4}-\d{2}-\d{2}$/;

export const itemPreviewKinds: OptionPreview["kind"][] = ["board", "list", "timeline"];

export function normalizeQuestions(
  requested: Question[] | undefined,
): Question[] {
  const asked = Array.isArray(requested) ? requested : [];
  const questions = asked.slice(0, maxQuestions).map(normalizeQuestion);
  if (!questions.length) throw new Error(t("control.questionsRequired"));
  return questions;
}

function trimText(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw.trim() || undefined : undefined;
}

export function isCalendarDate(date: string) {
  if (!calendarDatePattern.test(date)) return false;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(date);
}

function calendarDate(raw: unknown): string | undefined {
  const date = trimText(raw);
  return date && isCalendarDate(date) ? date : undefined;
}

function normalizePreviewItems(raw: unknown): PreviewItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, maxPreviewItems).flatMap((item) => {
    const title = trimText(item?.title);
    if (!title) return [];
    const details = {
      id: trimText(item.id),
      stage: trimText(item.stage),
      assignee: trimText(item.assignee),
      start: calendarDate(item.start),
      due: calendarDate(item.due),
    };
    return [{ title, ...Object.fromEntries(Object.entries(details).filter(([, detail]) => detail)) }];
  });
}

function normalizePreview(raw: OptionPreview | undefined, hasItems: boolean): OptionPreview | undefined {
  if (!raw || !optionPreviewKinds.includes(raw.kind)) return undefined;
  if (itemPreviewKinds.includes(raw.kind)) return hasItems ? { kind: raw.kind } : undefined;
  const content = typeof raw.content === "string" ? raw.content : "";
  return content.trim() && content.length <= maxPreviewContentLength ? { kind: raw.kind, content } : undefined;
}

function normalizePreviews(raw: Question, labels: string[]): Pick<Question, "previews" | "previewItems"> {
  if (!labels.length || !Array.isArray(raw.previews)) return {};
  const previewItems = normalizePreviewItems(raw.previewItems);
  const previews = raw.previews
    .filter((_, index) => labels[index])
    .map((preview) => normalizePreview(preview, previewItems.length > 0));
  if (!previews.some(Boolean)) return {};
  const showsItems = previews.some((preview) => preview && itemPreviewKinds.includes(preview.kind));
  return { previews, ...(showsItems ? { previewItems } : {}) };
}

function normalizeQuestion(raw: Question & { other?: boolean }): Question {
  const question = typeof raw?.question === "string" ? raw.question.trim() : "";
  if (!question) throw new Error(t("control.questionEmpty"));
  const labels = Array.isArray(raw.options) ? raw.options.map((option) => String(option).trim()) : [];
  const options = labels.filter(Boolean);
  const descriptions = Array.isArray(raw.descriptions)
    ? raw.descriptions.filter((_, index) => labels[index]).map(trimText)
    : undefined;
  return {
    question,
    ...(typeof raw.header === "string" && raw.header.trim()
      ? { header: raw.header.trim() }
      : {}),
    ...(options.length
      ? { options, ...(descriptions?.some(Boolean) ? { descriptions } : {}) }
      : {}),
    ...normalizePreviews(raw, labels),
    ...(raw.suggestFirstOption === false ? { suggestFirstOption: false } : {}),
    ...(raw.multiple ? { multiple: true } : {}),
    allowsOtherAnswer: raw.allowsOtherAnswer ?? raw.other ?? true,
  };
}
