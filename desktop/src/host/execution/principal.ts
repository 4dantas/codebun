import { collectDeliveries, performRequest, type Coordination } from "./principal-requests";
import { type TurnResult, type VerificationCheck } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import { maxDelegates, remoteAction } from "./principal-action";
import { instructions } from "./principal-instructions";
import { maxReportLength, requireGoalBudget } from "./principal-reports";
export { remoteAction } from "./principal-action";

const maxExchanges = 6;

interface PrincipalReply extends TurnResult {
  checks?: VerificationCheck[];
}

export async function coordinateRemote(
  core: DesktopSession,
  prompt: string,
  signal: AbortSignal,
  execute: (request: string, nonce: string) => Promise<PrincipalReply>,
) {
  const coordination: Coordination = {
    core,
    principal: core.main,
    generation: core.main.generation,
    signal,
    reviewed: new Map(),
    reports: [],
    pending: new Map(),
    remaining: Math.min(core.maxActors - 1, maxDelegates),
  };
  for (let exchange = 0; exchange < maxExchanges; exchange++) {
    signal.throwIfAborted();
    countExchange(core, exchange);
    const nonce = crypto.randomUUID();
    const { reports, remaining } = coordination;
    const reply = await execute(
      [prompt, ...reports, instructions(core, nonce, remaining)].join("\n\n"),
      nonce,
    );
    const settled = await answerReply(coordination, reply, nonce);
    if (settled) return settled;
  }
  return exchangeLimitReply(coordination);
}

function countExchange(core: DesktopSession, exchange: number) {
  const goal =
    core.conversation.mode === "goal" ? core.conversation.goal : undefined;
  requireGoalBudget(core, exchange ? 1 : 0);
  if (exchange && goal) {
    goal.turns++;
    core.store.saveConversation(core.conversation);
  }
}

async function answerReply(
  coordination: Coordination,
  reply: PrincipalReply,
  nonce: string,
): Promise<PrincipalReply | undefined> {
  const { pending } = coordination;
  const request = remoteAction(reply.text, nonce);
  if (reply.status !== "completed") return reply;
  if (request) return performRequest(coordination, request, reply.checks);
  if (!pending.size) return reply;
  await collectDeliveries(coordination, [...pending.values()]);
}

async function exchangeLimitReply(coordination: Coordination) {
  const { pending, reports } = coordination;
  if (pending.size)
    await collectDeliveries(coordination, [...pending.values()]);
  const notice = t("execution.exchangeLimit", { count: maxExchanges });
  return {
    status: "completed" as const,
    text: [
      notice,
      ...reports.map((report) => report.slice(0, maxReportLength)),
    ].join("\n\n"),
  };
}
