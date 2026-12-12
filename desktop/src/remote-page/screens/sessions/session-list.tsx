import type { ReactNode } from "react";
import type {
  BackgroundSession,
  SessionSummary,
} from "../../../contracts/protocol";
import { i18n, useT } from "../../i18n";
import { Badge, EngineMark, StatusDot, Tile, agentName } from "../../design";
import { Check, Star } from "../../design/icons";
import {
  formatDateTime,
  formatRelativeTime,
} from "../../../../../src/presentation/format";
import { isWaitingForYou } from "./session-filter";

export type SessionRow = Pick<
  SessionSummary,
  | "id"
  | "title"
  | "engine"
  | "state"
  | "running"
  | "waiting"
  | "project"
  | "starred"
  | "archived"
  | "snoozed"
  | "snoozedUntil"
  | "needsYou"
> & { current?: boolean; heldElsewhere?: boolean; updatedAt?: string };

const snoozeDateOptions = {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
} as const;

export const rowFromSummary = (session: SessionSummary): SessionRow => ({
  ...session,
  updatedAt: session.updatedAt ?? session.createdAt,
});

export const rowFromBackground = (session: BackgroundSession): SessionRow => ({
  id: session.id,
  title: session.title,
  engine: session.engine,
  waiting: session.waiting,
  running: !session.waiting,
  updatedAt: session.updatedAt ?? session.startedAt,
});

function SessionStatus({ session }: { session: SessionRow }) {
  const t = useT();
  return (
    <span className="remote-status">
      {session.state === "failed" ? (
        <>
          <StatusDot tone="error" />
          <span className="shrink-0 text-error">{t("remote.failed")}</span>
        </>
      ) : session.waiting ? (
        <>
          <StatusDot tone="warning" />
          <span className="shrink-0 text-warning">{t("remote.waiting")}</span>
        </>
      ) : (
        session.running && (
          <>
            <StatusDot tone="success" pulse />
            <span className="shrink-0 text-success">
              {t("projects.running")}
            </span>
          </>
        )
      )}
      <time className="truncate" dateTime={session.updatedAt}>
        {[
          agentName(session.engine),
          session.project,
          session.updatedAt &&
            formatRelativeTime(session.updatedAt, i18n.locale),
        ]
          .filter(Boolean)
          .join(" · ")}
      </time>
    </span>
  );
}

function snoozeLabel(session: SessionRow, t: ReturnType<typeof useT>) {
  const until =
    session.snoozedUntil &&
    formatDateTime(session.snoozedUntil, i18n.locale, snoozeDateOptions);
  return until
    ? t("remote.snoozedUntil", { date: until })
    : t("remote.snoozed");
}

function SessionMarks({ session }: { session: SessionRow }) {
  const t = useT();
  const needsYou = isWaitingForYou(session) && !session.waiting;
  if (!needsYou && !session.snoozed && !session.archived) return null;
  return (
    <span className="remote-session-marks">
      {needsYou && <Badge tone="warning">{t("remote.needsYou")}</Badge>}
      {session.snoozed && <Badge tone="info">{snoozeLabel(session, t)}</Badge>}
      {session.archived && <Badge>{t("remote.archived")}</Badge>}
    </span>
  );
}

function SessionSummaryLines({ session }: { session: SessionRow }) {
  const t = useT();
  return (
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-1.5">
        {session.starred && (
          <Star
            active
            aria-label={t("remote.starred")}
            className="size-4 shrink-0 text-warning"
          />
        )}
        <span className="truncate font-medium">{session.title}</span>
      </span>
      <SessionStatus session={session} />
      <SessionMarks session={session} />
    </span>
  );
}

export function SessionList({
  label,
  sessions,
  disabled,
  onSelect,
  actions,
}: {
  label: string;
  sessions: SessionRow[];
  disabled: boolean;
  onSelect: (id: string) => void;
  actions?: (session: SessionRow) => ReactNode;
}) {
  const t = useT();
  return (
    <ul aria-label={label} className="remote-sessions">
      {sessions.map((session) => (
        <li
          key={session.id}
          className="remote-session"
          data-current={session.current || undefined}
        >
          <button
            type="button"
            className="remote-session-open"
            aria-current={session.current || undefined}
            disabled={disabled || session.heldElsewhere}
            onClick={() => onSelect(session.id)}
          >
            <Tile>
              <EngineMark engine={session.engine} size={18} />
            </Tile>
            <SessionSummaryLines session={session} />
            {session.current && (
              <span
                role="img"
                aria-label={t("remote.current")}
                className="flex shrink-0 text-accent"
              >
                <Check className="size-5" />
              </span>
            )}
          </button>
          {actions?.(session)}
        </li>
      ))}
    </ul>
  );
}
