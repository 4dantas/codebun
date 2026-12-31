import { visiblePrompt } from "../sessions/message-mentions";
import { defaultSpaceId, projectSpace, readSpaces } from "../sessions/project-spaces";
import { splitReferences } from "../../../../src/adapters/workspace/composer-content";
import type { PromptCommands, PromptFeedback, PromptLearning } from "../../contracts/prompt-learning";
import type { DesktopSession } from "../ports/session-port";

const PROMPT_HISTORY_LIMIT = 500;
const FEEDBACK_LIMIT = 256;
const CORRECTION_LIMIT = 500;
const FEATURE_COUNT = 6;
const MAX_CORRECTION_LENGTH = 150;
const MAX_SAVED_CHARACTERS = 400;
type PromptStore = Pick<
  DesktopSession["store"],
  "preference" | "setPreference" | "writeSessionChanges" | "promptMessages"
>;
interface PromptSession {
  conversation: { id: string; workspace: { id: string; activeRootId: string } };
  store: PromptStore;
}

function isRatio(score: number) {
  return Number.isFinite(score) && score >= 0 && score <= 1;
}

function hasValidFingerprint({ fingerprint, features }: PromptFeedback) {
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{16}$/.test(fingerprint))
    return false;
  return Array.isArray(features) && features.length === FEATURE_COUNT && features.every(isRatio);
}

function isSavedCount(saved: number) {
  return Number.isInteger(saved) && saved >= 0 && saved <= MAX_SAVED_CHARACTERS;
}

function validFeedback(signal: PromptFeedback) {
  if (!signal || !hasValidFingerprint(signal)) return false;
  return isRatio(signal.retained) && isSavedCount(signal.saved);
}

function isCorrectionPhrase(phrase: unknown) {
  if (typeof phrase !== "string" || !phrase.length) return false;
  return phrase.length <= MAX_CORRECTION_LENGTH && !/[\r\n\0]/.test(phrase);
}

function validCorrection(pair: [string, string, number]) {
  if (!Array.isArray(pair) || pair.length !== 3) return false;
  const count = pair[2];
  return Number.isSafeInteger(count) && count >= 0 && [pair[0], pair[1]].every(isCorrectionPhrase);
}

function learningKey(rootId: string) {
  return `desktop:prompt-learning:v1:${rootId}`;
}

function readLearning(store: PromptStore, rootId: string): PromptLearning {
  const saved = store.preference(learningKey(rootId));
  if (saved) {
    try {
      const profile: PromptLearning = JSON.parse(saved);
      return {
        feedback: profile.feedback.slice(-FEEDBACK_LIMIT).filter(validFeedback),
        corrections: profile.corrections.slice(-CORRECTION_LIMIT).filter(validCorrection),
      };
    } catch {}
  }
  return { feedback: [], corrections: [] };
}

function appendLearning(store: PromptStore, rootId: string, updates: PromptLearning) {
  if (!rootId) return;
  store.writeSessionChanges(() => {
    const previous = readLearning(store, rootId);
    const feedback = previous.feedback.concat(updates.feedback.filter(validFeedback)).slice(-FEEDBACK_LIMIT);
    const dictionary = new Map(previous.corrections.map((entry) => [entry[0], entry]));
    for (const entry of updates.corrections) {
      if (entry[1] === "" && entry[2] === 0) dictionary.delete(entry[0]);
      else if (validCorrection(entry)) dictionary.set(entry[0], entry);
    }
    const corrections = [...dictionary.values()].slice(-CORRECTION_LIMIT);
    store.setPreference(learningKey(rootId), JSON.stringify({ feedback, corrections }));
  });
}

function scopedRoot(rootId: string, spaceId: string) {
  return !rootId || spaceId === defaultSpaceId ? rootId : `${spaceId}:${rootId}`;
}

function learningScope({ conversation, store }: PromptSession) {
  return scopedRoot(conversation.workspace.activeRootId, projectSpace(readSpaces(store), conversation.workspace.id));
}

function readContext({ conversation, store }: PromptSession, workspaceIds?: string[]): ReturnType<PromptCommands["promptContext"]> {
  const rootId = conversation.workspace.activeRootId;
  return {
    conversationId: conversation.id,
    rootId,
    ...readLearning(store, learningScope({ conversation, store })),
    history: store.promptMessages(PROMPT_HISTORY_LIMIT, workspaceIds).map((message) => ({
      text: splitReferences(visiblePrompt(message)).text,
      scope:
        message.conversationId === conversation.id
          ? "session"
          : message.rootId === rootId
            ? "project"
            : "personal",
    })),
  };
}

export function promptCommands(session: () => PromptSession, projects?: () => string[]): PromptCommands {
  return {
    promptContext: () => readContext(session(), projects?.()),
    recordPromptLearning: (updates) => {
      const { conversation, store } = session();
      const spaceId = updates.spaceId ?? projectSpace(readSpaces(store), conversation.workspace.id);
      appendLearning(store, scopedRoot(updates.rootId, spaceId), updates);
    },
    promptStatistics: () => {
      const { conversation, store } = session();
      const { feedback } = readLearning(store, learningScope({ conversation, store }));
      return {
        evaluated: feedback.length,
        accepted: feedback.filter((signal) => signal.retained === 1).length,
        saved: feedback.reduce((sum, signal) => sum + signal.saved, 0),
      };
    },
  };
}
