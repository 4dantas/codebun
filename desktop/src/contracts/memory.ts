import type { MemoryNote, MemoryScope } from "../../../src/domain/memory";
export interface MemoryState {
  notes: Array<MemoryNote & { sessionTitle?: string }>;
  daily: boolean;
  next?: number;
  canUndo: boolean;
}
export interface MemoryCommands {
  memoryList(input: { scope: MemoryScope }): MemoryState;
  memorySave(input: {
    scope: MemoryScope;
    id?: string;
    summary: string;
    body: string;
    revision?: string;
  }): MemoryState;
  memoryForget(input: {
    scope: MemoryScope;
    id: string;
    revision: string;
  }): MemoryState;
  memoryDaily(input: { scope: MemoryScope; enabled: boolean }): MemoryState;
  memoryUndo(input: { scope: MemoryScope }): MemoryState;
}
