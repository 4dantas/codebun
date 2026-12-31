import type { ChangedRange, RepositoryBase, RepositoryMention, RepositoryStatus } from "../api/repository-reader";

export interface Change {
  path: string;
  oldPath?: string;
  index: string;
  worktree: string;
  conflict: boolean;
  kind?: "nestedRepository" | "submodule";
  hasSubmoduleCommitChange?: boolean;
}
export type Operation = "merge" | "rebase" | "cherry-pick" | "revert";
export interface Tracking {
  ahead: number;
  behind: number;
}
export interface MutationWarning { warning: string }
export interface Status {
  operation?: Operation;
  tracking?: Tracking;
  canPublish: boolean;
  root: string;
  branch: string;
  head?: string;
  changes: Change[];
  hasGitHubCli: boolean;
  aiSession?: AiSession;
}
export type AiAction = "prepare" | "resolve" | "custom";
export interface AiSession {
  id: string;
  action: AiAction;
  root: string;
  requestedAt: string;
}
export interface Patch {
  patch: string;
  hunks: string[];
  isTooLarge?: boolean;
}
export interface Branch {
  name: string;
  current: boolean;
  merged: boolean;
}
export interface Worktree {
  path: string;
  head: string;
  branch?: string;
  main: boolean;
  current: boolean;
  locked: boolean;
  task?: { id: string; title: string; isActive: boolean };
}
export interface LineBlame {
  hash: string;
  author: string;
  mail: string;
  time: number;
  summary: string;
  message: string;
}
export interface Commit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  path?: string;
}
export interface Stash {
  stashReference: string;
  hash: string;
  subject: string;
}
export interface PullRequest {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  baseRefName: string;
}
export interface Check {
  name: string;
  state: string;
  link: string;
}
export interface Requests {
  repositoryStatus: { input: { root: string }; output: RepositoryStatus | null };
  repositoryRanges: { input: { file: string; base: RepositoryBase }; output: ChangedRange[] };
  gitHeadText: { input: { file: string }; output: { head: string; text: string } | null };
  gitBlameLine: { input: { file: string; head: string; line: number }; output: LineBlame | null };
  repositoryMention: { input: { kind: Parameters<RepositoryMention>[1] }; output: string };
  repositories: { input: void; output: Repository[] };
  status: { input: void; output: Status | null };
  init: { input: void; output: string };
  operation: {
    input: { operation: Operation; action: "continue" | "abort"; confirmed?: boolean };
    output: string;
  };
  manage: {
    input: { action: AiAction; root: string; rootId: string; prompt?: string };
    output: AiSession;
  };
  explain: { input: { rootId: string; title: string; patch: string }; output: { id: string } };
  commitMessage: {
    input: { rootId: string; amend?: boolean };
    output: { message: string };
  };
  diff: { input: { path: string; staged: boolean }; output: Patch };
  prepareStage: { input: { path: string }; output: boolean };
  prepareDiscard: {
    input: { path: string };
    output: { expected: string; isUntracked: boolean };
  };
  change: {
    input: {
      path: string;
      action: "stage" | "unstage" | "discard";
      expected?: string;
      permanent?: boolean;
      confirmed?: boolean;
    };
    output: void | { needsPermanentConfirmation: true };
  };
  hunk: {
    input: { path: string; staged: boolean; index: number; expected: string };
    output: void;
  };
  commit: {
    input: { message: string; amend: boolean; amendedHead?: string; confirmed?: boolean };
    output: void;
  };
  branches: { input: void; output: Branch[] };
  remoteBranches: { input: void; output: string[] };
  branch: {
    input: {
      action: "create" | "switch" | "compare" | "delete";
      force?: boolean;
      name: string;
      confirmed?: boolean;
    };
    output: string;
  };
  worktrees: { input: void; output: Worktree[] };
  worktree: {
    input: { action: "compare" | "remove"; path: string; confirmed?: boolean };
    output: string;
  };
  history: { input: { path?: string }; output: Commit[] };
  show: { input: { hash: string; path?: string }; output: string };
  blame: { input: { path: string }; output: string };
  headMessage: { input: void; output: string };
  stashes: { input: void; output: Stash[] };
  stash: {
    input: {
      action: "save" | "apply" | "pop" | "drop" | "show";
      stashReference?: string;
      hash?: string;
      message?: string;
      confirmed?: boolean;
    };
    output: string | MutationWarning;
  };
  remote: {
    input: { action: "pull" | "push" | "publish" | "fetch" | "merge" | "rebase" };
    output: string | MutationWarning;
  };
  prs: { input: void; output: PullRequest[] };
  checks: { input: { number: number }; output: Check[] };
  createPr: {
    input: { title: string; body: string; base: string };
    output: string;
  };
}
export interface Repository {
  rootId: string;
  name: string;
  path: string;
  repository?: string;
  branch?: string;
  changes?: number;
  error?: string;
}
export interface Notices {
  repositoryChanged: { root: string };
  output: { root?: string; stream: "stdout" | "stderr"; text: string };
  branch: { root: string; branch: string };
  progress: { root?: string; action: string; state: "running" | "complete" | "failed" };
}
