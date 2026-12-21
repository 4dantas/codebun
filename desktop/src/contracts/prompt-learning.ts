export interface PromptFeedback {
  fingerprint: string;
  features: number[];
  retained: number;
  saved: number;
}

export interface PromptLearning {
  feedback: PromptFeedback[];
  corrections: [string, string, number][];
}

export interface PromptCommands {
  promptContext(): PromptLearning & {
    conversationId: string;
    rootId: string;
    history: { text: string; scope: "session" | "project" | "personal" }[];
  };
  recordPromptLearning(input: PromptLearning & { rootId: string; spaceId?: string }): void;
  promptStatistics(): { evaluated: number; accepted: number; saved: number };
}
