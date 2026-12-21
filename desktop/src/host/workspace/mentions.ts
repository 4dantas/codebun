import { listAutomaticTargets, type ExecutionSnapshot } from "../../../../src/domain/execution-settings";
import type { Message } from "../../../../src/domain/types";
import { clipMentionText, mentionTextLimit } from "../../features/api/mention-text";
export { clipMentionText } from "../../features/api/mention-text";
import type { Attachment } from "../../contracts/protocol";

export const mentionLimits = {
  textCharacters: mentionTextLimit,
  recentMessages: 12,
  messageCharacters: 2_000,
};

const escapeCharacter = String.fromCharCode(27);
const bellCharacter = String.fromCharCode(7);
const ansiControlCodes = new RegExp(
  `${escapeCharacter}\\[[0-9;?]*[ -/]*[@-~]|${escapeCharacter}\\][^${bellCharacter}${escapeCharacter}]*(?:${bellCharacter}|${escapeCharacter}\\\\)|${escapeCharacter}[()][A-Za-z0-9]`,
  "g",
);

export const stripTerminalControlCodes = (output: string) =>
  output
    .replace(ansiControlCodes, "")
    .replace(/\r(?!\n)/g, "\n")
    .replace(/\r/g, "");

export const mentionAttachment = (
  id: string,
  name: string,
  text: string,
): Attachment => ({
  id,
  kind: "text",
  name,
  text,
});

export const terminalMentionText = (title: string, output: string) =>
  `Terminal output: ${title}\n\n${clipMentionText(stripTerminalControlCodes(output).trimEnd(), mentionLimits.textCharacters, "tail")}`;

export function conversationMentionText(
  title: string,
  transcript: readonly Message[],
) {
  const recentMessages = transcript
    .filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        message.text.trim(),
    )
    .slice(-mentionLimits.recentMessages)
    .map(
      (message) =>
        `${message.role === "user" ? "User" : "Assistant"}:\n${clipMentionText(message.text.trim(), mentionLimits.messageCharacters, "head")}`,
    );
  return clipMentionText(
    `Conversation: ${title}\n\n${recentMessages.join("\n\n") || "(no messages)"}`,
    mentionLimits.textCharacters,
    "tail",
  );
}

type Machine = ExecutionSnapshot["machines"][number];

export function machineMentionSources(machines: Machine[]) {
  return machines.map(({ id, name, kind, address }) => ({
    id,
    title: name,
    detail: [kind?.toUpperCase() ?? "TLS", address ?? id].join(" · "),
  }));
}

function describeExecutionKind(machine: Machine, policy: ExecutionSnapshot["effective"]) {
  if (machine.kind !== "ssh" || policy.mode === "isolated")
    return "This is isolated execution, not direct SSH access.";
  return policy.internet && policy.credentials
    ? "Without directory this is isolated execution, which needs isolated agents set up on the machine. If the user asks for work on this machine itself, such as its services, files or deploys, use spawn_agent with this machine_id and directory, an existing absolute folder there. The agent CLI installed on the machine then works directly in that folder with the SSH account, outside a container. Set editing true when it must change files or run commands."
    : "This is isolated execution. Direct work in a folder of this machine needs the Internet and Credentials permissions, which the person allows in the execution settings.";
}

export function machineMentionText(machine: Machine, policy: ExecutionSnapshot["effective"]) {
  const { id, name, kind } = machine;
  const enabled = kind !== "virtual" && policy.remoteTargets.includes(id);
  const isOnRequest = enabled && !listAutomaticTargets(policy).includes(id);
  const reference = JSON.stringify({
    name,
    machine_id: id,
    kind: kind ?? "tls",
    enabled,
    ...(enabled && { assignment: isOnRequest ? "on_request" : "automatic" }),
  });
  const delegation = policy.mode === "isolated" ? "a delegate action" : "spawn_agent";
  const instruction = enabled
    ? "Only if the user asks to run a project task here, use " + delegation + " with this machine_id. Do not substitute another machine. " + describeExecutionKind(machine, policy)
    : "This machine is not enabled for remote tasks. The person turns on Receives tasks on its card in the execution settings. Do not substitute another machine.";
  return `CodeBun machine reference: ${reference}\n${instruction}`;
}
