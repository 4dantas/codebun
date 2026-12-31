import type { HostContext } from "../api/host";
import type { createDiagnosticsBoard } from "./diagnostics-board";
import { extensionOf } from "./file-uris";
import type { hostMessages } from "./host-i18n";
import type { createServerConfigStore } from "./server-configs";
import type { ServerPool } from "./server-pool";
import type { Notices } from "./shared";

export interface LspSession {
  context: HostContext<Notices>;
  messages: () => (typeof hostMessages)[keyof typeof hostMessages];
  configs: ReturnType<typeof createServerConfigStore>;
  diagnostics: ReturnType<typeof createDiagnosticsBoard>;
  pool: ServerPool;
  isDisposed: () => boolean;
}

export const serverConfigFor = ({ configs }: LspSession, path: string) =>
  configs
    .read()
    .find(
      (config) =>
        config.enabled && config.extensions.includes(extensionOf(path)),
    );

export const findServerWithDocument = ({ pool }: LspSession, path: string) =>
  pool.running().find((candidate) => candidate.documents.has(path));

export function serverWithDocument(session: LspSession, path: string) {
  const server = findServerWithDocument(session, path);
  if (!server) throw new Error(session.messages().fileNotOpen);
  return server;
}
