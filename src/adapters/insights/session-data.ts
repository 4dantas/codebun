import type { MetricsEvent } from "../metrics";
import type { Conversation, Message, Task } from "../../domain/types";

export interface SessionData {
  conversation: Conversation;
  messages: readonly Message[];
  tasks: readonly Task[];
  events: readonly MetricsEvent[];
}

export const toMillis = (at: string) => Date.parse(at);
