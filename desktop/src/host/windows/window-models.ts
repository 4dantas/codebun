import { isAccountEngine, type EngineId, type ModelOption } from "../../../../src/domain/types";
import { activeRoot } from "../../../../src/domain/workspace";
import type { DesktopSession } from "../ports/session-port";
import { type HostWindowContext } from "./host-window";

export function connectedEngines<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
): EngineId[] {
  return context.plugins.ids().filter((id) => !isAccountEngine(id) && context.plugins.connected(id));
}

export function refreshModels<Session extends DesktopSession>(
  context: HostWindowContext<Session>,
  core: Session,
  engine: EngineId,
  force = false,
): Promise<boolean> {
  const adapter = context.plugins.adapters[engine];
  const isPrincipal = core.main.engine === engine;
  const session = isPrincipal ? core.main.session : undefined;
  if (
    !adapter ||
    !context.plugins.connected(engine) ||
    core.closing ||
    (isPrincipal && core.main.busy && !session)
  )
    return Promise.resolve(false);
  const cwd = activeRoot(core.conversation.workspace).path;
  const listModels = session
    ? session.listModels && (() => session.listModels!())
    : adapter.listModels
      ? () => adapter.listModels!(cwd)
      : adapter.seedModels && !core.cachedModels(engine).length
        ? () => adapter.seedModels!(cwd)
        : undefined;
  if (!listModels) return Promise.resolve(false);
  return context.catalogues
    .refresh(engine, core.store, listModels, force)
    .then((changed) => {
      if (changed && core === context.core && !context.stopping) context.push();
      return changed;
    });
}

export function pickerModels(
  core: DesktopSession,
  engine: EngineId,
  models = core.cachedModels(engine),
): ModelOption[] {
  const allowed = core.allowedModels(engine);
  const selected =
    engine === core.conversation.engine ? core.conversation.model : undefined;
  return allowed
    ? models.filter(
        (model) => allowed.includes(model.id) || model.id === selected,
      )
    : models;
}
