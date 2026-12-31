import type { ReviewPatch } from "../domain/workspace-files";
import type { ChangeSet, RootFolder } from "../domain/types";

export interface Checkpoint {
  undoesRestore?: boolean;
  ref: string;
  number: number;
  commit: string;
  createdAt: string;
}

export interface CheckpointRestore {
  status: "applied" | "conflict" | "unknown";
  error?: string;
  warning?: string;
  backup: Checkpoint;
}

export interface ChangeIntegration {
  recipe?(root: string): import("../domain/project-recipe").ApprovedRecipe | undefined;
  verifyGoal?(root: string, commands: string[][], signal: AbortSignal): Promise<import("../domain/types").VerificationCheck[]>;
  repositoryOf(path: string): Promise<string | undefined>;
  prepare(root: RootFolder, options?: { runActions?: boolean }): Promise<ChangeSet>;
  finish(change: ChangeSet, options?: { runActions?: boolean }): Promise<ChangeSet>;
  apply(
    change: ChangeSet,
    expectedRevision: string,
    operationId: string,
    policy?: { verifyEligibility(): void | Promise<void>; remotePrincipal: boolean; signal?: AbortSignal },
  ): Promise<ChangeSet>;
  reviewChanges?(repository: string, base?: string, previous?: string): Promise<{diff: string; revision: string; delta?: string}>;
  workingDiff(repository: string, base?: string): Promise<string>;
  status(repository: string): Promise<string>;
  createCheckpoint(
    repository: string,
    conversationId: string,
  ): Promise<Checkpoint>;
  listCheckpoints(
    repository: string,
    conversationId: string,
  ): Promise<Checkpoint[]>;
  reviewCheckpoint(
    repository: string,
    conversationId: string,
    ref: string,
  ): Promise<ReviewPatch>;
  restoreCheckpoint(
    repository: string,
    conversationId: string,
    ref: string,
    operationId: string,
  ): Promise<CheckpointRestore>;
  cleanWorktrees(): Promise<number>;
  worktreeUsage(): Promise<{ count: number; bytes: number }>;
}
