import type { ChangeSet, RootFolder } from "../domain/types";

export interface Checkpoint {
  ref: string;
  number: number;
  commit: string;
  createdAt: string;
}

export interface CheckpointRestore {
  status: "applied" | "conflict" | "unknown";
  error?: string;
  backup: Checkpoint;
}

export interface ChangeIntegration {
  repositoryOf(path: string): Promise<string | undefined>;
  prepare(root: RootFolder): Promise<ChangeSet>;
  finish(change: ChangeSet, options?: { runActions?: boolean }): Promise<ChangeSet>;
  apply(
    change: ChangeSet,
    expectedRevision: string,
    operationId: string,
  ): Promise<ChangeSet>;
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
  ): Promise<string>;
  restoreCheckpoint(
    repository: string,
    conversationId: string,
    ref: string,
    operationId: string,
  ): Promise<CheckpointRestore>;
  cleanWorktrees(): Promise<number>;
  worktreeUsage(): Promise<{ count: number; bytes: number }>;
}
