import { mentionsName, withoutMentions, type MentionRange, type SentPrompt } from "../../../../src/domain/message-mentions";
import type { Message, TranscriptDelta } from "../../contracts/protocol";

const machineHeader = "CodeBun machine reference: ";

function readMachine(text: string) {
  if (!text.startsWith(machineHeader)) return;
  const [header, instruction, extra] = text.split("\n");
  if (!header || extra !== undefined || !instruction?.includes("Do not substitute another machine.")) return;
  if (!instruction.startsWith("Only if the user asks to run a project task here, use ") &&
      !instruction.startsWith("This machine is not enabled for remote tasks.")) return;
  try {
    const machine = JSON.parse(header.slice(machineHeader.length));
    if (typeof machine?.name === "string" && typeof machine.machine_id === "string" &&
        typeof machine.enabled === "boolean" && ["ssh", "tls", "virtual"].includes(machine.kind))
      return { name: machine.name as string, kind: machine.kind as string };
  } catch {}
}

function legacyMachineRanges(text: string) {
  const ranges: MentionRange[] = [];
  let start = text.indexOf("\n\n" + machineHeader);
  while (start >= 0) {
    const next = text.indexOf("\n\n", start + 2);
    const end = next < 0 ? text.length : next;
    const machine = readMachine(text.slice(start + 2, end));
    if (machine && mentionsName(text.slice(0, start), machine.name))
      ranges.push({ name: machine.name, start, end });
    start = text.indexOf("\n\n" + machineHeader, end);
  }
  return ranges;
}

function sentMentions({ text, mentionRanges }: SentPrompt) {
  return mentionRanges ?? legacyMachineRanges(text);
}

export function visiblePrompt(prompt: SentPrompt) {
  return withoutMentions({ text: prompt.text, mentionRanges: sentMentions(prompt) });
}

export function presentMessage(message: Message): TranscriptDelta["rows"][number] {
  if (message.role !== "user" || message.sender) return message;
  const ranges = sentMentions(message);
  if (!ranges.length) return message;
  const { mentionRanges, ...row } = message;
  const text = withoutMentions({ text: row.text, mentionRanges: ranges });
  if (text === row.text) return message;
  const mentions = ranges.map(({ name, start, end }) => {
    const context = row.text.slice(start + 2, end);
    const machine = readMachine(context);
    return { name, text: context, ...(machine && { machineKind: machine.kind }) };
  });
  return { ...row, text, mentions };
}

export function presentRemoteMessage(message: Message) {
  if (message.role !== "user" || message.sender) return message;
  const { mentionRanges, ...row } = message;
  return { ...row, text: visiblePrompt(message) };
}
