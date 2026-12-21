import type { Coordinator } from "../../../../src/application/coordinator";
import type {
  CoordinatorStore,
  StoredSession,
} from "../../../../src/ports/persistence";
import type { SavedWorkspaceFolders } from "../../../../src/adapters/workspace/load";
import type {
  Message,
  Conversation,
  Permission,
  Task,
  Workspace,
} from "../../../../src/domain/types";

interface DesktopSessionStore extends CoordinatorStore, SavedWorkspaceFolders {
  readonly writes: number;
  allConversations(): Conversation[];
  preferenceKeys(prefix: string): string[];
  addWorkspaceFolder(workspaceId: string, path: string): void;
  removeWorkspaceFolders(workspaceId: string, paths: string[]): void;
  touchedSince(previousWriteCount: number): number[] | undefined;
  transcriptRows(conversationId: string, ids: number[]): Message[];
  promptMessages(limit: number, workspaceIds?: string[]): { text: string; conversationId: string; rootId: string | null }[];
  sessionRows(workspaceId: string, now?: Date): StoredSession[];
  inactiveSessionRows(cutoff: string, now: string): StoredSession[];
  expireSessionSnoozes(now: string): boolean;
  writeSessionChanges<Change>(write: () => Change): Change;
  moveConversationToWorkspace(conversation: Conversation, workspace: Workspace): void;
  folders(workspaceId: string): { id: string; name: string }[];
  createFolder(workspaceId: string, name: string): string;
  renameFolder(id: string, name: string): void;
  deleteFolder(id: string): void;
  moveSession(conversationId: string, folderId: string | null): void;
  setSessionStar(conversationId: string, starred: boolean): void;
  setSessionArchived(conversationId: string, archived: boolean, now?: string): void;
  isSessionArchived(conversationId: string): boolean;
  setSessionSnoozed(conversationId: string, snoozed: boolean, wakeAt?: string): void;
  acknowledgeFollowUp(conversationId: string): void;
  deleteConversation(conversationId: string): void;
  deletePreferences(prefix: string): void;
  inspectTasks(
    conversationId: string,
    shouldSummarize?: boolean,
    taskId?: string,
  ): { task: Task; open?: number }[];
  pendingSessionIds(): Set<string>;
  pendingPermissions(conversationId: string): Permission[];
  isConversationUndispatched(conversationId: string): boolean;
  deleteUndispatchedConversation(conversationId: string): void;
}

export type DesktopSession = Coordinator<DesktopSessionStore>;
