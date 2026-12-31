import { randomUUID } from "node:crypto";
import type {
  SDKUserMessage,
  Query,
  SDKControlInitializeResponse,
} from "@anthropic-ai/claude-agent-sdk";
import { stringOptions, withTimeout } from "./model-settings";
import type { ModelOption } from "../../domain/types";
import { scopedClaudeSpawn } from "./claude-process";

export const claudeSdk = () => import("@anthropic-ai/claude-agent-sdk");

export class ClaudePromptStream implements AsyncIterable<SDKUserMessage> {
  private queued: SDKUserMessage[] = [];
  private wake?: () => void;
  private ended = false;
  push(text: string, uuid?: ReturnType<typeof randomUUID>) {
    this.queued.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: "",
      ...(uuid ? { uuid } : {}),
    });
    this.wake?.();
  }
  close() {
    this.ended = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    while (!this.ended) {
      if (this.queued.length) {
        yield this.queued.shift()!;
        continue;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

export function modelCatalog(
  init: SDKControlInitializeResponse,
): ModelOption[] {
  const catalog = new Map<string, ModelOption>();
  for (const announced of init.models || []) {
    const id = announced.resolvedModel || announced.value;
    const previous = catalog.get(id);
    catalog.set(id, {
      id,
      name: announced.displayName || id,
      description: announced.description,
      efforts: stringOptions(announced.supportedEffortLevels),
      supportsThinking: announced.supportsAdaptiveThinking === true,
      isDefault: announced.value === "default" || previous?.isDefault,
    });
  }
  return [...catalog.values()];
}

export async function appliedSettings(
  stream: Query,
): Promise<{ model?: string; effort?: string }> {
  const native = stream as Query & {
    getSettings?: () => Promise<{
      applied?: { model?: unknown; effort?: unknown };
    }>;
  };
  if (typeof native.getSettings !== "function") return {};
  try {
    const { applied } = await withTimeout(native.getSettings(), 5000);
    return {
      model: typeof applied?.model === "string" ? applied.model : undefined,
      effort: typeof applied?.effort === "string" ? applied.effort : undefined,
    };
  } catch {
    return {};
  }
}

export function selectedModel(
  init: SDKControlInitializeResponse,
  requested?: string,
) {
  const announced = (init.models || []).find((model) =>
    requested
      ? model.value === requested || model.resolvedModel === requested
      : model.value === "default",
  );
  return (
    announced?.resolvedModel ||
    announced?.value ||
    requested ||
    (init.models?.length === 1 ? init.models[0]?.value : undefined)
  );
}

export interface ClaudeMetadataTarget {
  executable: string;
  cwd: string;
  model?: string;
  environment?: NodeJS.ProcessEnv;
}

export async function readClaudeMetadata<T>(
  { executable, cwd, model, environment }: ClaudeMetadataTarget,
  read: (stream: Query, init: SDKControlInitializeResponse) => Promise<T>,
) {
  const prompts = new ClaudePromptStream();
  const { query } = await claudeSdk();
  const stream = query({
    prompt: prompts,
    options: {
      cwd,
      model,
      ...(environment ? { env: environment } : {}),
      pathToClaudeCodeExecutable: executable,
      ...scopedClaudeSpawn(),
      settingSources: ["user", "project", "local"],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
    },
  });
  const consuming = (async () => {
    try {
      for await (const _message of stream) {
      }
    } catch {}
  })();
  try {
    const init = await withTimeout(stream.initializationResult());
    return await withTimeout(read(stream, init));
  } finally {
    prompts.close();
    stream.close();
    await withTimeout(consuming, 2000).catch(() => {});
  }
}
