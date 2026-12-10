import type { Coordinator } from "../../../../src/application/coordinator";
import type {
  CoordinatorStore,
  StoredSession,
} from "../../../../src/ports/persistence";
import type {
  Message,
  Permission,
  Task,
} from "../../../../src/domain/types";

interface DesktopSessionStore extends CoordinatorStore {
  readonly writes: number;
  additionalWorkspaceFolders(workspaceId: string): string[];
  addWorkspaceFolder(workspaceId: string, path: string): void;
  touchedSince(previousWriteCount: number): number[] | undefined;
  transcriptRows(conversationId: string, ids: number[]): Message[];
  sessionRows(workspaceId: string): StoredSession[];
  folders(workspaceId: string): { id: string; name: string }[];
  createFolder(workspaceId: string, name: string): string;
  renameFolder(id: string, name: string): void;
  deleteFolder(id: string): void;
  moveSession(conversationId: string, folderId: string | null): void;
  setSessionStar(conversationId: string, starred: boolean): void;
  setSessionArchived(conversationId: string, archived: boolean): void;
  isSessionArchived(conversationId: string): boolean;
  deleteConversation(conversationId: string): void;
  deletePreferences(prefix: string): void;
  inspectTasks(
    conversationId: string,
    shouldSummarize?: boolean,
    taskId?: string,
  ): { task: Task; open?: number }[];
  pendingPermissions(conversationId: string): Permission[];
  isConversationUndispatched(conversationId: string): boolean;
  deleteUndispatchedConversation(conversationId: string): void;
}

export type DesktopSession = Coordinator<DesktopSessionStore>;
