export type RepositoryMark = "M" | "A" | "D" | "R" | "U" | "!";

export interface RepositoryStatus {
  branch?: string;
  marks: Record<string, RepositoryMark>;
  ignored: string[];
}

export interface ChangedRange {
  line: number;
  count: number;
  kind: "added" | "modified" | "deleted";
}

export type RepositoryBase = "HEAD" | "index";

export type RepositoryMention = (rootId: string, kind: "changes" | "branch") => Promise<string>;
