import type { RpcProcess } from "./rpc";
import { configChoices } from "./acp-models";
import { stripVTControlCharacters } from "node:util";
import type { ModelOption } from "../../domain/types";
import { run } from "../process/process";

export function parseCursorModels(output: string) {
  const models: ModelOption[] = [];
  let selectedModel: string | undefined;
  let previous: ModelOption | undefined;
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9][\w.:/-]*?)\s*-\s+(.+)$/.exec(line);
    if (!match) {
      if (previous && /^\s+\S/.test(line)) previous.name += " " + line.trim();
      else previous = undefined;
      continue;
    }
    const [, id, label] = match;
    const markers =
      /\s+\((current|default|current, default|default, current)\)$/.exec(
        label!,
      );
    if (markers?.[1]?.includes("current")) selectedModel = id;
    previous = {
      id: id!,
      name: markers ? label!.slice(0, markers.index).trim() : label!.trim(),
      efforts: [],
      isDefault: markers?.[1]?.includes("default") ?? false,
    };
    if (!models.some((model) => model.id === id)) models.push(previous);
  }
  return {
    models,
    selectedModel: selectedModel || models.find((model) => model.isDefault)?.id,
  };
}

export async function readCursorModels(executable: string, cwd: string) {
  try {
    const { stdout, code } = await run([executable, "--list-models"], {
      cwd,
      timeoutMs: 8000,
    });
    if (code === 0) return parseCursorModels(stdout.toString());
  } catch {}
  return { models: [], selectedModel: undefined };
}

export const cursorPickerCapabilities = {
  _meta: { parameterizedModelPicker: true },
};

export function cursorEffortConfig(options: any[]) {
  return (
    options.find(
      (option) =>
        option.type === "select" &&
        [
          "effort",
          "reasoning",
          "reasoning_effort",
          "thought_level",
          "thinking_level",
        ].includes(option.id),
    ) ??
    options.find(
      (option) =>
        option.category === "thought_level" &&
        option.type === "select" &&
        option.id !== "thinking",
    )
  );
}

export function cursorEffort(value: string) {
  return value === "extra-high" ? "xhigh" : value;
}

export function cursorEffortSettings(options: any[]) {
  const effort = cursorEffortConfig(options);
  const efforts = configChoices(effort).map((choice) =>
    cursorEffort(choice.value),
  );
  return {
    efforts,
    defaultEffort: effort && cursorEffort(effort.currentValue),
    supportsThinking: efforts.length > 0,
  };
}

export async function listCursorModelOptions(
  rpc: RpcProcess,
): Promise<ModelOption[]> {
  const response = await rpc.request("cursor/list_available_models", {}, 3000);
  if (!Array.isArray(response?.models)) return [];
  return response.models.flatMap((model: any) =>
    typeof model?.value === "string" && Array.isArray(model.configOptions)
      ? [
          {
            id: model.value,
            name: model.name || model.value,
            ...cursorEffortSettings(model.configOptions),
          },
        ]
      : [],
  );
}

export function largestCursorContext(option: any): string | undefined {
  let largest = 0;
  let selected: string | undefined;
  for (const { value } of configChoices(option)) {
    const size = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(value);
    if (!size) continue;
    const unit = size[2]?.toLowerCase();
    const tokens =
      Number(size[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1);
    if (tokens > largest) {
      largest = tokens;
      selected = value;
    }
  }
  return selected;
}
