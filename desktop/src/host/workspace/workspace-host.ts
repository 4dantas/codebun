import type { Coordinator } from "../../../../src/application/coordinator";
import type { DocumentCommands } from "../../contracts/document-commands";
import type { Locale } from "../../contracts/protocol";
import type { Terminals } from "./terminals";

export interface WorkspaceFilesHost {
  core(): Pick<Coordinator, "conversation" | "store" | "tasks">;
  root(): string;
  project(id?: string): { path: string };
  locale(): Locale;
  toast(kind: "info", text: string): void;
  pickFolder(): Promise<string | null | undefined>;
  pickFiles(): Promise<string[]>;
  openWorkspace(path: string): Promise<unknown>;
  trash(path: string): Promise<void>;
  terminals(): Pick<Terminals, "list" | "attach">;
}

export type DocumentHandlers = {
  [K in keyof DocumentCommands]: (
    ...commandArguments: Parameters<DocumentCommands[K]>
  ) =>
    | ReturnType<DocumentCommands[K]>
    | Promise<ReturnType<DocumentCommands[K]>>;
};
