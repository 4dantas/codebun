import { textIn } from "../../../../src/i18n/core";
import type { HostCommandsContext } from "../ports/host-command-context";
import type { DesktopSession } from "../ports/session-port";
import { readSpaces, spacesKey, type SpaceCatalog } from "../sessions/project-spaces";

export function spaceOperations<Session extends DesktopSession>(context: HostCommandsContext<Session>) {
  const unavailable = () => new Error(textIn(context.locale, "host.spaceUnavailable"));
  function requireSpace(catalog: SpaceCatalog, spaceId: string) {
    const space = catalog.spaces.find((candidate) => candidate.id === spaceId);
    if (!space) throw unavailable();
    return space;
  }

  function updateSpaces(change: (catalog: SpaceCatalog) => void) {
    const { store } = context.core;
    store.writeSessionChanges(() => {
      const catalog = readSpaces(store);
      change(catalog);
      store.setPreference(spacesKey, JSON.stringify(catalog));
    });
    context.schedule();
  }

  return { updateSpaces, requireSpace, unavailable };
}
