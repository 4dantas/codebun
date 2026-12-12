import { sessionAutoArchiveDayChoices, type SnoozeDuration } from "../../contracts/protocol";
import type { Preferences } from "../../../../src/ports/persistence";
import type { DesktopSession } from "../ports/session-port";

export const sessionAutoArchiveDaysKey = "sessions:auto-archive-days";
const defaultAutoArchiveDays = 30;
const millisecondsPerHour = 60 * 60 * 1000;
const hoursPerDay = 24;
const daysPerWeek = 7;
const morningWakeHour = 9;

export function isSnoozeDuration(duration: unknown): duration is SnoozeDuration {
  return duration === "hour" || duration === "tomorrow" || duration === "week";
}

export function isSessionAutoArchiveDays(days: number) {
  return sessionAutoArchiveDayChoices.some((choice) => choice === days);
}

export function readSessionAutoArchiveDays(store: Pick<Preferences, "preference">) {
  const days = Number(store.preference(sessionAutoArchiveDaysKey) ?? defaultAutoArchiveDays);
  return isSessionAutoArchiveDays(days) ? days : defaultAutoArchiveDays;
}

export function sessionWakeAt(duration: SnoozeDuration | undefined, now = new Date()) {
  switch (duration) {
    case "hour":
      return new Date(now.getTime() + millisecondsPerHour).toISOString();
    case "tomorrow": {
      const tomorrow = new Date(now);
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(morningWakeHour, 0, 0, 0);
      return tomorrow.toISOString();
    }
    case "week":
      return new Date(now.getTime() + daysPerWeek * hoursPerDay * millisecondsPerHour).toISOString();
  }
}

export function sweepInactiveSessions(
  store: DesktopSession["store"],
  isLiveSession: (sessionId: string) => boolean,
  now: Date,
) {
  const sweptAt = now.toISOString();
  return store.writeSessionChanges(() => {
    const didExpireSnoozes = store.expireSessionSnoozes(sweptAt);
    const days = readSessionAutoArchiveDays(store);
    if (!days) return didExpireSnoozes;
    const cutoff = new Date(now.getTime() - days * hoursPerDay * millisecondsPerHour).toISOString();
    const sessions = store.inactiveSessionRows(cutoff, sweptAt).filter(
      (session) => !session.holderPid && !session.needsFollowUp && !isLiveSession(session.id),
    );
    for (const session of sessions) store.setSessionArchived(session.id, true, sweptAt);
    return didExpireSnoozes || sessions.length > 0;
  });
}
