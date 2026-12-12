import type { SnoozeDuration } from "../../../contracts/protocol";
import type { RunAction } from "../../host/exclusive-action";
import { call } from "../../host/store";
import { useT } from "../../i18n";
import { IconButton, Menu, type MenuItem } from "../../design";
import { Archive, Clock, Ellipsis, Pencil, Star } from "../../design/icons";
import type { SessionRow } from "./session-list";

type Translate = ReturnType<typeof useT>;

const snoozeChoices = [
  { duration: "hour", label: "remote.snooze.hour" },
  { duration: "tomorrow", label: "remote.snooze.tomorrow" },
  { duration: "week", label: "remote.snooze.week" },
  { duration: undefined, label: "remote.snooze.open" },
] as const satisfies readonly {
  duration: SnoozeDuration | undefined;
  label: string;
}[];

function snoozeItems(
  session: SessionRow,
  t: Translate,
  runChange: RunAction,
): MenuItem[] {
  if (session.snoozed)
    return [
      {
        id: "unsnooze",
        group: "",
        label: t("remote.unsnooze"),
        icon: <Clock />,
        onSelect: () =>
          runChange(() =>
            call("sessionSnooze", { id: session.id, snoozed: false }),
          ),
      },
    ];
  if (session.running || session.waiting || session.needsYou) return [];
  return snoozeChoices.map((choice, index) => ({
    id: `snooze:${choice.duration ?? "open"}`,
    group: index === 0 ? t("remote.snooze") : undefined,
    label: t(choice.label),
    icon: <Clock />,
    onSelect: () =>
      runChange(() =>
        call("sessionSnooze", {
          id: session.id,
          snoozed: true,
          ...(choice.duration && { duration: choice.duration }),
        }),
      ),
  }));
}

function sessionMenuItems(
  session: SessionRow,
  t: Translate,
  runChange: RunAction,
  onRename: () => void,
): MenuItem[] {
  return [
    { id: "rename", label: t("remote.rename"), icon: <Pencil />, onSelect: onRename },
    {
      id: "star",
      label: session.starred ? t("remote.unstar") : t("remote.star"),
      icon: <Star />,
      onSelect: () =>
        runChange(() =>
          call("setSessionStarred", { id: session.id, starred: !session.starred }),
        ),
    },
    ...snoozeItems(session, t, runChange),
    {
      id: "archive",
      group: "",
      label: session.archived ? t("remote.unarchive") : t("remote.archive"),
      icon: <Archive />,
      onSelect: () =>
        runChange(() =>
          call("sessionArchive", { id: session.id, archived: !session.archived }),
        ),
    },
  ];
}

export function SessionActions({
  session,
  disabled,
  runChange,
  onRename,
}: {
  session: SessionRow;
  disabled: boolean;
  runChange: RunAction;
  onRename: () => void;
}) {
  const t = useT();
  const label = t("remote.sessionActions", { title: session.title });
  return (
    <Menu
      label={label}
      side="bottom"
      align="end"
      items={sessionMenuItems(session, t, runChange, onRename)}
      trigger={
        <IconButton label={label} disabled={disabled} className="shrink-0">
          <Ellipsis />
        </IconButton>
      }
    />
  );
}
