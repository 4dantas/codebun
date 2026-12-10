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
