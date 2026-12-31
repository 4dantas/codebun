import type { Report } from "../../domain/insights";
import type { SessionData } from "./session-data";
import { principalRows, timeline } from "./session-timeline";
import { findProblems } from "./session-problems";
import { summarizeNumbers } from "./session-numbers";

export type { SessionData } from "./session-data";
export { timeline } from "./session-timeline";
export { longWaitMs } from "./session-problems";

export function analyzeSession(sessionData: SessionData): Report {
  const messages = principalRows(sessionData);
  const segments = timeline(sessionData);
  return {
    version: 1,
    conversationId: sessionData.conversation.id,
    title: sessionData.conversation.title,
    engine: sessionData.conversation.engine,
    request: messages
      .find((message) => message.role === "user")
      ?.text.slice(0, 4000),
    timeline: segments,
    numbers: summarizeNumbers(sessionData, messages, segments),
    problems: findProblems(sessionData, messages),
  };
}
