import { t } from "../../i18n/core";
import type { EventSink, SessionOptions } from "../../domain/types";
import { elicitMcp } from "./codex-elicitation";

async function answerUserInput(params: any, sink: EventSink) {
  const questions = (params.questions || []).map((asked: any) => ({
    question: asked.question,
    header: asked.header,
    options: asked.options?.map((option: any) => option.label),
    descriptions: asked.options?.some((option: any) => option.description)
      ? asked.options.map((option: any) => option.description)
      : undefined,
    allowsOtherAnswer: asked.isOther === true,
  }));
  const answer = await sink.ask({
    id: `codex:input:${params.itemId}`,
    title: t("adapter.question", { name: "Codex" }),
    detail: "",
    questions,
  });
  if (!answer.allow) return { answers: {} };
  return {
    answers: Object.fromEntries(
      (params.questions || []).map((asked: any) => [
        asked.id,
        {
          answers: [answer.answers?.[asked.question] || answer.text || ""],
        },
      ]),
    ),
  };
}

export function codexRequestHandler(options: SessionOptions, sink: EventSink) {
  return async (method: string, params: any) => {
    if (method === "item/permissions/requestApproval")
      return {
        permissions: options.readOnly ? {} : params.permissions,
        scope: "turn",
      };
    if (method.includes("requestApproval"))
      return { decision: options.readOnly ? "decline" : "accept" };
    if (method === "item/tool/requestUserInput")
      return answerUserInput(params, sink);
    if (method === "mcpServer/elicitation/request")
      return elicitMcp(params, sink);
    throw new Error(t("codex.unsupportedRequest", { method }));
  };
}
