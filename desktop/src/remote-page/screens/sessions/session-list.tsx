import { ListBox } from "@heroui/react";
import type {
  BackgroundSession,
  SessionSummary,
} from "../../../contracts/protocol";
import { i18n, useT } from "../../i18n";
import { EngineMark, StatusDot, Tile, agentName } from "../../design";
import { Check } from "../../design/icons";
import { formatRelativeTime } from "../../../../../src/presentation/format";

export type SessionRow = Pick<
  SessionSummary,
  "id" | "title" | "engine" | "running" | "waiting" | "project"
> & { current?: boolean; heldElsewhere?: boolean; updatedAt?: string };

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
      {session.waiting ? (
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

export function SessionList({
  label,
  sessions,
  disabled,
  onSelect,
}: {
  label: string;
  sessions: SessionRow[];
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  return (
    <ListBox
      aria-label={label}
      selectionMode="none"
      className="remote-sessions"
      disabledKeys={sessions
        .filter(
          (session) =>
            disabled || (session.heldElsewhere && !session.running),
        )
        .map((session) => session.id)}
      onAction={(key) => onSelect(String(key))}
    >
      {sessions.map((session) => (
        <ListBox.Item
          key={session.id}
          id={session.id}
          textValue={session.title}
          className="remote-session"
          data-current={session.current || undefined}
        >
          <Tile>
            <EngineMark engine={session.engine} size={18} />
          </Tile>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{session.title}</span>
            <SessionStatus session={session} />
          </span>
          {session.current && (
            <span
              role="img"
              aria-label={t("remote.current")}
              className="flex shrink-0 text-accent"
            >
              <Check className="size-5" />
            </span>
          )}
        </ListBox.Item>
      ))}
    </ListBox>
  );
}
