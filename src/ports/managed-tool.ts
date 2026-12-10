import type { SessionPreparer } from "./session-tools";

export interface ManagedTool<Status extends { enabled: boolean } = { enabled: boolean }>
  extends SessionPreparer {
  readonly id: string;
  status(root: string): Promise<Status>;
  install?(): Promise<Status>;
  cancelInstallAndReadStatus?(): Promise<Status>;
  uninstall?(): Promise<Status>;
  setEnabled(enabled: boolean): void | Promise<Status>;
}
