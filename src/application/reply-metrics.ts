import { addUsage } from "../domain/usage";
import type { ReplyMeasurement, ReplyMetrics } from "../domain/reply-metrics";
import type { UsageRecord, UsageTotals } from "../domain/types";
import type { Actor } from "./actor";
import type { GoalTurnsContext } from "./goal-turns";

interface PendingReply {
  startedAt: number;
  afterMessageId: number;
  firstTextMs?: number;
  usage: UsageTotals;
  estimated: boolean;
}

const pendingReplies = new WeakMap<Actor, PendingReply>();

export function beginReply(actor: Actor, afterMessageId: number) {
  pendingReplies.set(actor, {
    startedAt: performance.now(),
    afterMessageId,
    usage: {},
    estimated: false,
  });
}

function elapsedMilliseconds(reply: PendingReply) {
  return Math.round(performance.now() - reply.startedAt);
}

export function markFirstText(actor: Actor, text: string, receivedAt: number) {
  const reply = pendingReplies.get(actor);
  if (reply && text.trim()) reply.firstTextMs ??= Math.max(0, Math.round(receivedAt - reply.startedAt));
}

export function addReplyUsage(actor: Actor, record: UsageRecord) {
  const reply = pendingReplies.get(actor);
  if (!reply) return;
  reply.usage = addUsage(reply.usage, record.delta);
  reply.estimated ||= record.approximate;
}

export type ReplyEnding = "completed" | "interrupted" | "failed";

export function finishReply(coordinator: GoalTurnsContext, actor: Actor, ending: ReplyEnding) {
  const pending = pendingReplies.get(actor);
  if (!pending) return;
  pendingReplies.delete(actor);
  const reply: ReplyMetrics = {
    ...pending.usage,
    durationMs: elapsedMilliseconds(pending),
    firstTextMs: pending.firstTextMs,
    estimated: pending.estimated || undefined,
    interrupted: ending === "interrupted" || undefined,
    failed: ending === "failed" || undefined,
  };
  const measurement: ReplyMeasurement = {
    conversationId: coordinator.conversation.id,
    actorId: actor.id,
    afterMessageId: pending.afterMessageId,
    reply,
  };
  return coordinator.writes.until(() => coordinator.store.tryWrite(() => coordinator.store.recordReplyMetrics(measurement)));
}
