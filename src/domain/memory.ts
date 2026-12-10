export interface MemoryNote {
  id: string;
  summary: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  session: string;
}

export type MemoryScope = "project" | "user";
