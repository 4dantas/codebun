import type { SessionSummary } from "../../../contracts/protocol";

export const sessionFilters = ["all", "snoozed", "archived"] as const;
export type SessionFilter = (typeof sessionFilters)[number];

type FilteredSession = Pick<
  SessionSummary,
  "archived" | "snoozed" | "starred" | "waiting" | "needsYou" | "running"
>;

export function isInSessionFilter(
  session: FilteredSession,
  filter: SessionFilter,
) {
  if (filter === "archived") return !!session.archived;
  if (filter === "snoozed") return !!session.snoozed && !session.archived;
  return !session.archived && !session.snoozed;
}

export const isWaitingForYou = (session: FilteredSession) =>
  !!session.waiting || (!!session.needsYou && !session.running);

const listingRank = (session: FilteredSession) =>
  (session.starred ? 0 : 2) + (isWaitingForYou(session) ? 0 : 1);

export function listSessionsInFilter<Session extends FilteredSession>(
  sessions: Session[],
  filter: SessionFilter,
) {
  return sessions
    .filter((session) => isInSessionFilter(session, filter))
    .sort((first, second) => listingRank(first) - listingRank(second));
}
