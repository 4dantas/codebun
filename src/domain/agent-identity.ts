import type { Message } from "./types";

export const maxAgentNameLength = 80;

export function normalizeAgentName(requestedName: unknown): string | undefined {
  if (typeof requestedName !== "string" || /[\p{Cc}\p{Cf}]/u.test(requestedName)) return;
  const name = requestedName.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (!name || Array.from(name).length > maxAgentNameLength) return;
  return name;
}

const firstNames = [
  "Alex", "Ari", "Bento", "Bia", "Caio", "Clara", "Davi", "Dora",
  "Eli", "Eva", "Flora", "Gael", "Hugo", "Iara", "Ivo", "Jade",
  "Lia", "Lina", "Luca", "Luna", "Maia", "Mila", "Nara", "Nico",
  "Noa", "Otto", "Ravi", "Rita", "Rosa", "Theo", "Tina", "Yuri",
] as const;
export function agentName({ id, name }: { id: string; name?: string }): string {
  const normalized = normalizeAgentName(name);
  if (normalized) return normalized.split(" ")[0]!;
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++)
    hash = Math.imul(hash ^ id.charCodeAt(i), 16777619) >>> 0;
  return firstNames[hash % firstNames.length]!;
}

export function agentLabel(agent: { id: string; name?: string; model?: string; effort?: string }): string {
  return [agentName(agent), agent.model, agent.effort].filter(Boolean).join(" · ");
}

export function sameMessageAuthor(
  leftMessage: Pick<Message, "actorId" | "engine" | "sender">,
  rightMessage: Pick<Message, "actorId" | "engine" | "sender">,
): boolean {
  return leftMessage.actorId === rightMessage.actorId &&
    (leftMessage.sender?.engine ?? leftMessage.engine) === (rightMessage.sender?.engine ?? rightMessage.engine) &&
    hasSameSenderProfile(leftMessage.sender, rightMessage.sender);
}

function hasSameSenderProfile(left: Message["sender"], right: Message["sender"]): boolean {
  return left?.id === right?.id && left?.model === right?.model && left?.effort === right?.effort;
}
