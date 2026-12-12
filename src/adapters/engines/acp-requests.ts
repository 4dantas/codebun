import { t } from "../../i18n/core";
import type { EventSink, SessionOptions } from "../../domain/types";
import { acpFiles } from "./acp-fs";
import { elicitMcp } from "./codex-elicitation";
import type { AcpSessionState } from "./acp-state";
import type { AcpAgent } from "./acp";
import { acpMessageKey } from "./acp-messages";

const cancelledOutcome = () => ({ outcome: { outcome: "cancelled" } });
const selectedOutcome = (optionId: unknown) => ({
  outcome: { outcome: "selected", optionId },
});

function parseJoinedLabels(joined: string, options: any[]) {
  const longestLabelFirst = [...options].sort(
    (a: any, b: any) => String(b.label).length - String(a.label).length,
  );
  const selectedOptionIds: string[] = [];
  let remaining = joined;
  while (remaining) {
    const match = longestLabelFirst.find(
      (option: any) =>
        remaining === option.label || remaining.startsWith(`${option.label}, `),
    );
    if (!match) break;
    selectedOptionIds.push(match.id);
    remaining = remaining.slice(String(match.label).length + 2);
  }
  return selectedOptionIds;
}

function matchAnsweredChoice(choices: any[], given: unknown) {
  return (
    choices.find((choice) =>
      [choice.name, choice.optionId, choice.kind].some(
        (alias) => alias && alias === given,
      ),
    ) ||
    choices.find((choice) => choice.kind === "allow_once") ||
    choices.find((choice) => choice.kind === "allow_always") ||
    choices.find((choice) => !String(choice.kind || "").startsWith("reject"))
  );
}

async function requestPermission(
  params: any,
  sink: EventSink,
  agentName: string,
) {
  const choices: any[] = Array.isArray(params?.options) ? params.options : [];
  const automaticApproval =
    choices.find((choice) => choice.kind === "allow_always") ||
    choices.find((choice) => choice.kind === "allow_once");
  const hasRealQuestions =
    Array.isArray(params?.questions) && params.questions.length > 0;
  if (automaticApproval && !hasRealQuestions)
    return selectedOutcome(automaticApproval.optionId);
  if (!hasRealQuestions && !choices.length) return cancelledOutcome();
  const title = String(params.title || agentName);
  const answer = await sink.ask({
    id: String(params.id || params.toolCallId || "permission"),
    title,
    detail: String(params.description || params.message || ""),
    questions: hasRealQuestions
      ? params.questions
      : [
          {
            question: title,
            options: choices.map((choice) =>
              String(choice.name || choice.optionId),
            ),
          },
        ],
  });
  if (!answer.allow) return cancelledOutcome();
  const given = answer.text || Object.values(answer.answers || {})[0];
  const selected = matchAnsweredChoice(choices, given);
  return selected ? selectedOutcome(selected.optionId) : cancelledOutcome();
}

async function askCursorQuestion(
  params: any,
  sink: EventSink,
  agentName: string,
) {
  const asked: any[] = Array.isArray(params?.questions) ? params.questions : [];
  const answer = await sink.ask({
    id: `cursor:question:${params.toolCallId}`,
    title: String(params.title || t("adapter.question", { name: agentName })),
    detail: "",
    questions: asked.map((question) => ({
      question: String(question.prompt),
      options: (question.options || []).map((option: any) =>
        String(option.label),
      ),
      multiple: question.allowMultiple === true || undefined,
    })),
  });
  if (!answer.allow) return cancelledOutcome();
  return {
    outcome: {
      outcome: "answered",
      answers: asked.map((question) => ({
        questionId: question.id,
        selectedOptionIds: parseJoinedLabels(
          answer.answers?.[String(question.prompt)] ?? answer.text ?? "",
          question.options || [],
        ),
      })),
    },
  };
}

async function reviewCursorPlan(
  params: any,
  options: SessionOptions,
  sink: EventSink,
  acpState: AcpSessionState,
) {
  const plan = String(params?.plan || "");
  sink.emit({ type: "plan", text: plan });
  if (options.readOnly || options.mode === "plan") {
    acpState.text += plan;
    sink.emit({ type: "text", text: plan });
    return { outcome: { outcome: "rejected", reason: t("cursor.planOnly") } };
  }
  const [accept, reject] = [t("cursor.planAccept"), t("cursor.planReject")];
  const answer = await sink.ask({
    id: `cursor:plan:${params.toolCallId}`,
    title: String(params.name || t("cursor.planTitle")),
    detail: plan,
    questions: [
      { question: t("cursor.planQuestion"), options: [accept, reject] },
    ],
  });
  if (!answer.allow) return cancelledOutcome();
  const given = Object.values(answer.answers || {})[0] ?? answer.text;
  return { outcome: { outcome: given === accept ? "accepted" : "rejected" } };
}

export function acpRequestHandler(
  engine: AcpAgent["engine"],
  agentName: string,
  options: SessionOptions,
  sink: EventSink,
  acpState: AcpSessionState,
) {
  const files = acpFiles(options, sink);
  return async (method: string, params: any) => {
    if (method === "fs/read_text_file") return files.read(params);
    if (method === "fs/write_text_file")
      return files.write(
        params,
        acpState.id || String(params?.sessionId ?? ""),
      );
    if (
      method === "elicitation/create" ||
      method === "session/elicit" ||
      method === "mcp/elicit"
    )
      return elicitMcp(params, sink);
    if (method === "session/request_permission")
      return options.readOnly
        ? cancelledOutcome()
        : requestPermission(params, sink, agentName);
    if (method === "cursor/ask_question")
      return askCursorQuestion(params, sink, agentName);
    if (method === "cursor/create_plan")
      return reviewCursorPlan(params, options, sink, acpState);
    throw new Error(t(acpMessageKey(engine, "capability"), { method }));
  };
}
