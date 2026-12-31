import { t } from "../i18n/core";
import type { Actor } from "./actor";
import { requiresAuthentication } from "./authentication";
import type { NativeSession } from "../domain/types";
import { errorMessage } from "../domain/types";
import { type SessionSettings, type SessionOpeningContext, type AdapterAttempt } from "./session-opening";

export interface OpeningAttempt {
  model: string | undefined;
  settings: SessionSettings;
  isPrincipal: boolean;
  allowedModels: string[] | undefined;
}

function modelBeforeSuccession(
  actor: Actor,
  { model, settings, isPrincipal, allowedModels }: OpeningAttempt,
): string | undefined {
  const { succeeds } = settings;
  return isPrincipal && actor.state !== "cancelling" && succeeds !== model &&
    (!allowedModels || (succeeds && allowedModels.includes(succeeds)))
    ? succeeds
    : undefined;
}

export async function openAdapterSession(
  coordinator: SessionOpeningContext,
  actor: Actor,
  attempt: AdapterAttempt,
): Promise<NativeSession> {
  const { adapter, options } = attempt;
  const openWithOptions = () => adapter.open(options, coordinator.sink(actor));
  let failure: unknown;
  try {
    return await openWithOptions();
  } catch (error) {
    failure = error;
  }
  const previousModel = modelBeforeSuccession(actor, attempt);
  if (previousModel && !requiresAuthentication(failure, actor.engine)) {
    options.model = previousModel;
    try {
      return await openWithOptions();
    } catch (error) {
      failure = error;
    }
  }
  if (!canReopenWithDefaults(actor, attempt, failure)) throw failure;
  if (!attempt.allowedModels) options.model = undefined;
  options.effort = undefined;
  options.ultracode = false;
  const session = await openWithOptions();
  coordinator.log(actor, t("core.savedSettingsUnavailable", { error: errorMessage(failure) }));
  return session;
}

function canReopenWithDefaults(
  actor: Actor,
  { isPrincipal, model, settings }: OpeningAttempt,
  error: unknown,
): boolean {
  const hasSavedSettings = model !== undefined || settings.effort !== undefined || !!settings.ultracode;
  return isPrincipal && !!settings.allowSavedFallback && hasSavedSettings &&
    !requiresAuthentication(error, actor.engine);
}
