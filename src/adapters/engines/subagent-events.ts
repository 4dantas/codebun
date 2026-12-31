import type { ToolActivity } from "./tool-activity";
import type { EngineEvent } from "../../domain/types";

export type Emit = (event: Extract<EngineEvent, { type: "subagent" }>) => void;

export const toSingleLine = (value: unknown) =>
  typeof value === "string"
    ? value.trim().split("\n")[0]!.slice(0, 200) || undefined
    : undefined;
export const describeActivity = (step?: ToolActivity) =>
  step && toSingleLine([step.title, step.target].filter(Boolean).join(" "));

export type StartSubagent = (
  id: string,
  name: unknown,
  title: unknown,
  background?: boolean,
) => void;
