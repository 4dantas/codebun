import type { SentPrompt } from "../domain/message-mentions";
import type {
  Conversation,
  EngineId,
  EventData,
  EventKind,
  Message,
  Permission,
  Task,
  UsageRecord,
} from "../domain/types";
import type { ReplyMeasurement } from "../domain/reply-metrics";
import type { StoredDelivery } from "../domain/models/outcomes";

export interface MessageInput {
  role: Message["role"];
  content: string | SentPrompt;
  engine?: EngineId;
  sender?: Message["sender"];
}

export interface MessageFilter {
  before?: number;
  actorId?: string;
  excludeCalls?: boolean;
}

export interface UsageSource {
  engine: string;
  nativeId: string;
  origin: string;
}

export interface NativeSessionLocation {
  engine: EngineId;
  nativeId: string;
  cwd: string;
  cursor?: number;
}

export interface PreferenceUpdate {
  related: Readonly<Record<string, string>>;
  enabledKey: string;
}

export interface Preferences {
  preference(key: string): string | undefined;
  setPreference(key: string, value: string): void;
  deletePreference(key: string): void;
}

export interface PrincipalSwitchRecord {
  actorId: string;
  event: EventData["switch"];
}

export interface ConversationStore {
  conversation(id: string): Conversation | undefined;
  saveConversation(conversation: Conversation): void;
  saveConversationSettings(
    conversation: Conversation,
    preferences: Readonly<Record<string, string>>,
    principalSwitch?: PrincipalSwitchRecord,
  ): void;
  conversations(workspaceId: string): Conversation[];
  workspaceFolderPaths(): string[];
  claim(conversationId: string): void;
  release(conversationId: string): void;
  holder(conversationId: string): number | undefined;
  addMessage(
    conversationId: string,
    actorId: string,
    messageInput: MessageInput,
  ): number;
  updateMessage(id: number, text: string): void;
  recordReplyMetrics(measurement: ReplyMeasurement): void;
  flushMessages(
    rows: { id: number; text: string }[],
    waitForWriter: boolean,
  ): boolean;
  tryWrite(write: () => void): boolean;
  messages(
    conversationId: string,
    limit?: number,
    messageFilter?: MessageFilter,
  ): Message[];
  transcript(conversationId: string, limit?: number): Message[];
  search(
    conversationId: string,
    text: string,
    actorId?: string,
  ): Pick<Message, "id" | "actorId" | "role" | "text" | "sender">[];
  firstUserMessage(conversationId: string): string | undefined;
  assistantTextsAfter(
    conversationId: string,
    actorId: string,
    after: number,
  ): string[];
  latestUsageRecords(conversationId: string): { actorId: string; record: UsageRecord }[];
  usageBaseline(
    conversationId: string,
    actorId: string,
    usageSource: UsageSource,
  ):
    | Pick<UsageRecord, "sessionTotal" | "modelTotals" | "approximate">
    | undefined;
  event<K extends EventKind>(
    conversationId: string,
    actorId: string,
    kind: K,
    payload: EventData[K],
  ): void;
  native(
    conversationId: string,
    actorId: string,
    engine: EngineId,
  ): { id: string; cursor: number; cwd: string } | null;
  saveNative(
    conversationId: string,
    actorId: string,
    nativeSessionLocation: NativeSessionLocation,
  ): void;
  pending(conversationId: string, permission: Permission): void;
  clearPending(id: string): void;
}

export interface TaskStore {
  saveTask(task: Task): Task;
  tasks(conversationId: string): Task[];
  recover(conversationId: string): { tasks: Task[]; rewritten: string[] };
  settledDeliveries(): StoredDelivery[];
  toolEvents(conversationId: string, actorId: string): EventData["tool"][];
}

export interface OperationJournal {
  operation(id: string): any;
  saveOperation(id: string, journalEntry: unknown): void;
  operations(): any[];
}

export interface CoordinatorStore
  extends ConversationStore, TaskStore, Preferences, OperationJournal {
  readonly path: string;
  close(): void;
}

export interface StoredSession {
  id: string;
  title: string;
  engine: EngineId;
  createdAt: string;
  rootId?: string;
  folder?: string;
  starred: boolean;
  archived: boolean;
  snoozed: boolean;
  snoozedUntil?: string;
  needsFollowUp: boolean;
  holderPid?: number;
}
