import type { EngineEvent, Message, NativeAgent } from "../domain/types";
import { t } from "../i18n/core";
import type { Actor } from "./actor";

const MAX_AGENT_MESSAGES = 200;
const MAX_MESSAGE_LENGTH = 32_000;

type AgentEvent = Extract<EngineEvent, { type: "subagent" }>;
type Address = Pick<NativeAgent, "actorId" | "id"> & { conversationId: string };

interface Session {
  conversation: { id: string };
  nativeAgents: NativeAgent[];
  actors: Map<string, Actor>;
}

function agentKey(agent: Pick<NativeAgent, "actorId" | "id">) {
  return JSON.stringify([agent.actorId, agent.id]);
}

function resolveAgent(session: Session, address: Address) {
  const agent = session.nativeAgents.find(
    (candidate) =>
      candidate.actorId === address.actorId && candidate.id === address.id,
  );
  if (!agent || session.conversation.id !== address.conversationId)
    throw new Error(t("core.taskNotFound"));
  const owner = session.actors.get(agent.actorId);
  const send =
    agent.state === "running" && !owner?.stopRequested
      ? owner?.session?.subagentMessenger?.(agent.id)
      : undefined;
  return { agent, send };
}

export class NativeAgentConversations {
  private readonly histories = new Map<string, Message[]>();
  private nextMessageId = 1;

  record(conversationId: string, agent: NativeAgent, event: AgentEvent) {
    const text = event.reply || event.detail;
    if (typeof text !== "string" || !text.trim()) return;
    const role =
      event.reply || event.state === "completed" ? "assistant" : "system";
    const previous = this.histories.get(agentKey(agent))?.at(-1);
    if (previous?.role === role && previous.text === text) return;
    this.append(conversationId, agent, role, text);
  }

  retain(agents: NativeAgent[]) {
    const retained = new Set(agents.map(agentKey));
    for (const key of this.histories.keys())
      if (!retained.has(key)) this.histories.delete(key);
  }

  detail(session: Session, address: Address) {
    const { agent, send } = resolveAgent(session, address);
    return {
      messages: this.histories.get(agentKey(agent))?.slice() ?? [],
      canMessage: !!send,
    };
  }

  async message(session: Session, input: Address & { text: string }) {
    const { agent, send } = resolveAgent(session, input);
    if (agent.state !== "running") throw new Error(t("core.taskEnded"));
    if (!send) throw new Error(t("core.nativeMessageUnavailable"));
    const text = input.text.trim();
    if (!text) return;
    await send(text);
    if (
      session.nativeAgents.some(
        (candidate) => agentKey(candidate) === agentKey(agent),
      )
    )
      this.append(input.conversationId, agent, "user", text);
  }

  private append(
    conversationId: string,
    agent: NativeAgent,
    role: Message["role"],
    text: string,
  ) {
    const key = agentKey(agent);
    const messages = this.histories.get(key) ?? [];
    messages.push({
      id: this.nextMessageId++,
      actorId: agent.id,
      conversationId,
      role,
      engine: agent.engine,
      sender:
        role === "assistant" && agent.name
          ? { id: agent.id, name: agent.name, engine: agent.engine }
          : undefined,
      text: text.slice(0, MAX_MESSAGE_LENGTH),
      recordedAt: new Date().toISOString(),
    });
    if (messages.length > MAX_AGENT_MESSAGES) messages.shift();
    this.histories.set(key, messages);
  }
}
