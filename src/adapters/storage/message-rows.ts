import { type SentPrompt } from "../../domain/message-mentions";
import { type Message } from "../../domain/types";

export const messageColumns =
  "SELECT id,conversation_id AS conversationId,actor_id AS actorId,role,text,engine,sender,mention_ranges AS ranges,recorded_at AS recordedAt FROM messages";
export const transcriptActor = "actor_id NOT LIKE 'call:%' AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=messages.actor_id AND conversation_id=messages.conversation_id)";
export const messageMatches = "role NOT IN ('reasoning','activity') AND instr(lower(text), lower(?2))>0";
export type MessageRow = Omit<Message, "sender"> & { sender: string | null };
export function readMessage<T extends { sender: string | null; ranges?: string | null }>(row: T) {
  const { sender, ranges, ...fields } = row;
  const message = ranges ? { ...fields, mentionRanges: JSON.parse(ranges) as SentPrompt["mentionRanges"] } : fields;
  return sender ? { ...message, sender: JSON.parse(sender) as NonNullable<Message["sender"]> } : message;
}
