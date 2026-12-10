import type { ManagedTool } from "../../../../src/ports/managed-tool";
import type { Preferences } from "../../../../src/ports/persistence";

export interface ManagedToolEntry {
  getTool(store?: Preferences): ManagedTool;
  installHomepage?: string;
  shutdown?(): Promise<void> | undefined;
}

export type ManagedToolTable = Readonly<Record<string, ManagedToolEntry | undefined>>;
