import { t } from "../../i18n/core";
import type { EventSink, TurnResult } from "../../domain/types";
import { withTimeout } from "./model-settings";
import { deferred, OutcomeUnknownError, RpcProcess } from "./rpc";
import { codexSubagents } from "./subagents";
import { describeCodexItem } from "./tool-activity";

function toolEvent(method: string, item: any) {
  const activity = describeCodexItem(item);
  if (!activity) return;
  const exitedWithError =
    typeof item.exitCode === "number" && item.exitCode !== 0;
  return {
    type: "tool" as const,
    id: item.id || "native",
    ...activity,
    state: exitedWithError ? "failed" : item.status || method.split("/")[1]!,
    detail:
      item.aggregatedOutput ||
      item.output ||
      item.error?.message ||
      (exitedWithError ? `exit ${item.exitCode}` : undefined),
  };
}

function usageEvent(params: any) {
  const totals = params.tokenUsage?.total || params.tokenUsage?.last || {};
  const last = params.tokenUsage?.last;
  return {
    type: "usage" as const,
    usage: {
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cachedInputTokens,
      cumulative: !!params.tokenUsage?.total,
      source: params.tokenUsage?.total
        ? ("cumulative" as const)
        : ("measured" as const),
      contextTokens: last
        ? last.inputTokens + (last.outputTokens || 0)
        : undefined,
      contextWindow: params.tokenUsage?.modelContextWindow ?? undefined,
    },
  };
}

function noticeText(method: string, params: any) {
  if (method === "error" && params.willRetry)
    return t("adapter.retrying", {
      name: "Codex",
      error: params.error?.message || "",
    });
  if (method === "warning" && params.message) return `Codex: ${params.message}`;
  if (method === "model/rerouted")
    return t("adapter.rerouted", {
      name: "Codex",
      from: params.fromModel,
      to: params.toModel,
    });
}

export class CodexTurns {
  threadId = "";
  private turnId = "";
  private text = "";
  private active?: ReturnType<typeof deferred<TurnResult>>;
  private readonly subagentTurns = new Map<string, string>();
  private readonly subagents: ReturnType<typeof codexSubagents>;

  constructor(
    private readonly rpc: RpcProcess,
    private readonly sink: EventSink,
  ) {
    this.subagents = codexSubagents((event) => {
      if (event.state !== "running") this.subagentTurns.delete(event.id);
      sink.emit(event);
    });
    rpc.on("closed", (error: Error) => this.active?.reject(error));
    rpc.on("notification", (method: string, params: any) =>
      this.receive(method, params),
    );
  }

  async start(prompt: string, turnParams: Record<string, unknown>) {
    if (this.active) throw new Error(t("codex.turnRunning"));
    this.text = "";
    const turn = deferred<TurnResult>();
    this.active = turn;
    void this.rpc
      .request(
        "turn/start",
        {
          threadId: this.threadId,
          input: [{ type: "text", text: prompt }],
          ...turnParams,
        },
        30000,
      )
      .then(
        (response) => {
          this.turnId = response.turn.id;
        },
        (error) => {
          if (this.active === turn) {
            this.active = undefined;
            turn.reject(error);
          }
        },
      );
    return turn.promise;
  }

  async steer(prompt: string) {
    if (!this.active || !this.turnId) throw new Error(t("codex.noTurn"));
    await this.steerTurn(this.threadId, this.turnId, prompt);
  }

  subagentMessenger(threadId: string) {
    const turnId = this.subagentTurns.get(threadId);
    if (!turnId || threadId === this.threadId) return undefined;
    return (text: string) => this.steerTurn(threadId, turnId, text);
  }

  private async steerTurn(threadId: string, expectedTurnId: string, prompt: string) {
    await this.rpc.request(
      "turn/steer",
      {
        threadId,
        input: [{ type: "text", text: prompt }],
        expectedTurnId,
      },
      30000,
    );
  }

  async interrupt() {
    if (!this.active) return;
    const interrupted = this.active;
    await this.rpc.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.turnId,
    });
    await withTimeout(
      interrupted.promise,
      15000,
      () =>
        new OutcomeUnknownError(
          t("adapter.cancelUnconfirmed", { name: "Codex" }),
        ),
    );
  }

  private receive(method: string, params: any) {
    if (this.threadId && params?.threadId && params.threadId !== this.threadId) {
      if (method === "turn/started") this.subagentTurns.set(params.threadId, params.turn.id);
      if (method === "turn/completed") this.subagentTurns.delete(params.threadId);
      return this.subagents.thread(params.threadId, method, params);
    }
    if (method === "turn/started") this.turnId = params.turn.id;
    this.receiveOutput(method, params);
    if (method === "item/started" || method === "item/completed")
      this.receiveItem(method, params.item);
    if (method === "thread/tokenUsage/updated")
      this.sink.emit(usageEvent(params));
    const notice = noticeText(method, params);
    if (notice) this.sink.emit({ type: "notice", text: notice });
    if (method === "turn/plan/updated")
      this.sink.emit({
        type: "plan",
        text: (params.plan || [])
          .map((planStep: any) => `${planStep.status}: ${planStep.step}`)
          .join("\n"),
      });
    if (method === "turn/completed") this.complete(params);
  }

  private receiveOutput(method: string, params: any) {
    if (method === "item/agentMessage/delta") {
      this.text += params.delta;
      this.sink.emit({ type: "text", text: params.delta });
    }
    if (
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta"
    )
      this.sink.emit({ type: "reasoning", text: params.delta });
    if (method === "item/reasoning/summaryPartAdded")
      this.sink.emit({ type: "reasoning", text: "\n\n" });
  }

  private receiveItem(method: string, item: any) {
    this.subagents.item(item);
    if (method === "item/completed" && item?.type === "contextCompaction")
      this.sink.emit({ type: "compacted" });
    if (
      method === "item/completed" &&
      item?.type === "imageGeneration" &&
      item.status === "completed" &&
      typeof item.savedPath === "string" &&
      item.savedPath.startsWith("/")
    )
      this.sink.emit({ type: "image", path: item.savedPath });
    const event = toolEvent(method, item);
    if (event) this.sink.emit(event);
  }

  private complete(params: any) {
    const turn = this.active;
    if (!turn) return;
    this.active = undefined;
    this.turnId = "";
    if (params.turn.status === "failed")
      turn.reject(
        new Error(params.turn.error?.message || t("codex.turnFailed")),
      );
    else
      turn.resolve({
        text: this.text,
        status:
          params.turn.status === "interrupted" ? "cancelled" : "completed",
      });
  }
}
