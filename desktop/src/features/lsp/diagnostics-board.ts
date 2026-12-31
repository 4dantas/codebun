import type { HostContext } from "../api/host";
import type { Server } from "./server";
import type { Diagnostic, Notices } from "./shared";

export function createDiagnosticsBoard(context: HostContext<Notices>) {
  const workspaceId = context.workspace().id;
  const published = new Map<string, { server: Server; items: Diagnostic[] }>();
  const publish = (path: string, diagnostics: Diagnostic[]) =>
    context.emit("diagnostics", { workspaceId, path, diagnostics });
  const clear = (path: string, server?: Server) => {
    if (server && published.get(path)?.server !== server) return;
    if (published.delete(path)) publish(path, []);
  };
  return {
    clear,
    clearFrom(server: Server) {
      for (const [path, received] of published)
        if (received.server === server) clear(path);
    },
    receive(server: Server, path: string, items: Diagnostic[]) {
      if (items.length) {
        published.set(path, { server, items });
        publish(path, items);
      } else if (published.get(path)?.server === server) clear(path);
    },
    of: (path: string) => published.get(path)?.items ?? [],
    all: () =>
      Object.fromEntries(
        [...published].map(([path, { items }]) => [path, items]),
      ),
  };
}
