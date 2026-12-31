import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

type TokenCount =
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheCreationTokens";

export function resultUsage(
  message: SDKResultMessage,
  contextModel: string | undefined,
) {
  const models = Object.fromEntries(
    Object.entries(message.modelUsage ?? {}).map(([model, usage]) => [
      model,
      {
        inputTokens:
          usage.inputTokens +
          (usage.cacheReadInputTokens || 0) +
          (usage.cacheCreationInputTokens || 0),
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens || 0,
        cacheCreationTokens: usage.cacheCreationInputTokens || 0,
        costUsd: usage.costUSD,
      },
    ]),
  );
  const perModel = Object.values(models);
  const hasPerModel = perModel.length > 0;
  const sum = (count: TokenCount) =>
    perModel.reduce((total, model) => total + (model[count] || 0), 0);
  const windows = Object.entries(message.modelUsage ?? {});
  const contextWindow = (windows.find(([model]) => model === contextModel) ??
    windows.find(
      ([model, usage]) =>
        !!contextModel &&
        (model.startsWith(`${contextModel}[`) ||
          usage.canonicalModel === contextModel),
    ) ??
    (windows.length === 1 ? windows[0] : undefined))?.[1].contextWindow;
  return {
    inputTokens: hasPerModel
      ? sum("inputTokens")
      : message.usage.input_tokens +
        (message.usage.cache_read_input_tokens || 0) +
        (message.usage.cache_creation_input_tokens || 0),
    outputTokens: hasPerModel
      ? sum("outputTokens")
      : message.usage.output_tokens,
    cacheReadTokens: hasPerModel
      ? sum("cacheReadTokens")
      : (message.usage.cache_read_input_tokens ?? undefined),
    cacheCreationTokens: hasPerModel
      ? sum("cacheCreationTokens")
      : (message.usage.cache_creation_input_tokens ?? undefined),
    costUsd: hasPerModel ? message.total_cost_usd : undefined,
    cumulative: hasPerModel,
    source: hasPerModel ? ("cumulative" as const) : ("estimated" as const),
    estimated: true,
    models: hasPerModel ? models : undefined,
    contextWindow,
  };
}
