import type { Permission } from "../../contracts/protocol";
import type { Tone } from "../design";

export type Question = NonNullable<Permission["questions"]>[number];
export type PreviewItem = NonNullable<Question["previewItems"]>[number];
export type OptionPreview = NonNullable<
  NonNullable<Question["previews"]>[number]
>;

export interface SampleRow {
  item: PreviewItem;
  position: number;
}

const DAY_IN_MILLISECONDS = 86_400_000;

const collectDistinct = (names: (string | undefined)[]) => [
  ...new Set(names.filter((name): name is string => !!name)),
];

export const collectStages = (items: PreviewItem[]) =>
  collectDistinct(items.map((item) => item.stage));

export const collectAssignees = (items: PreviewItem[]) =>
  collectDistinct(items.map((item) => item.assignee));

export function stageTone(stages: string[], stage: string | undefined): Tone {
  const position = stage ? stages.indexOf(stage) : -1;
  if (position < 1) return "neutral";
  return position === stages.length - 1 ? "success" : "warning";
}

export function readPeriod(item: PreviewItem) {
  const dates = [item.start ?? item.due, item.due ?? item.start]
    .filter((date): date is string => !!date)
    .sort();
  return dates.length ? { first: dates[0], last: dates[1] } : undefined;
}

export function orderByStart(rows: SampleRow[]) {
  const startOf = ({ item }: SampleRow) => readPeriod(item)?.first;
  return rows.toSorted((left, right) => {
    const [leftStart, rightStart] = [startOf(left), startOf(right)];
    if (!leftStart || !rightStart)
      return Number(!leftStart) - Number(!rightStart);
    return leftStart.localeCompare(rightStart);
  });
}

export function measureTimeline(items: PreviewItem[]) {
  const periods = items.flatMap((item) => readPeriod(item) ?? []);
  if (!periods.length) return undefined;
  const first = periods.map((period) => period.first).sort()[0];
  const last = periods.map((period) => period.last).sort().at(-1)!;
  const daysBetween = (from: string, to: string) =>
    (Date.parse(to) - Date.parse(from)) / DAY_IN_MILLISECONDS;
  const days = daysBetween(first, last) + 1;
  return {
    first,
    last,
    place: (item: PreviewItem) => {
      const period = readPeriod(item);
      return (
        period && {
          offset: daysBetween(first, period.first) / days,
          length: (daysBetween(period.first, period.last) + 1) / days,
        }
      );
    },
  };
}

export function readPreviewNote(notes: Record<string, string>, option: string) {
  return Object.hasOwn(notes, option) ? notes[option] : "";
}

export function describeNotes(picks: string[], notes: Record<string, string>) {
  return picks.map((option) => {
    const note = readPreviewNote(notes, option).trim();
    return note && picks.length > 1 ? `${option}: ${note}` : note;
  }).filter(Boolean).join("\n") || undefined;
}
