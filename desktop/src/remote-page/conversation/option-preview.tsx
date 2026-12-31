import { useState, type CSSProperties, type ReactNode } from "react";
import { formatDateTime } from "../../../../src/presentation/format";
import { Button, IconButton, Menu, Select, StatusDot } from "../design";
import { Undo2 } from "../design/icons";
import { i18n, useT } from "../i18n";
import {
  collectAssignees,
  collectStages,
  measureTimeline,
  orderByStart,
  readPeriod,
  stageTone,
  type OptionPreview as Preview,
  type PreviewItem,
  type SampleRow,
} from "./preview-sample";
import { Rich } from "./rich";
import "./option-preview.css";

const EVERYONE = "";

interface SampleViewProps {
  rows: SampleRow[];
  stages: string[];
  onMove: (position: number, stage: string) => void;
}

function formatDay(date: string) {
  return formatDateTime(date, i18n.locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

function SampleItem({
  row: { item, position },
  stages,
  onMove,
  children,
}: Omit<SampleViewProps, "rows"> & { row: SampleRow; children: ReactNode }) {
  const t = useT();
  const face = <span className="remote-sample-face">{children}</span>;
  if (stages.length < 2) return <div className="remote-sample-item">{face}</div>;
  return (
    <Menu
      label={t("remote.preview.stage")}
      items={stages.map((stage) => ({
        id: stage,
        label: stage,
        checked: stage === item.stage,
      }))}
      onSelect={(stage) => onMove(position, stage)}
      trigger={
        <button
          type="button"
          className="remote-sample-item"
          aria-label={[item.title, item.stage].filter(Boolean).join(", ")}
        >
          {face}
        </button>
      }
    />
  );
}

function ItemFacts({ item, facts }: { item: PreviewItem; facts: (string | undefined)[] }) {
  const shown = facts.filter(Boolean);
  return (
    <>
      <span className="remote-sample-title">{item.title}</span>
      {shown.length > 0 && (
        <span className="text-sm text-muted">{shown.join(" · ")}</span>
      )}
    </>
  );
}

function BoardPreview({ rows, stages, onMove }: SampleViewProps) {
  const t = useT();
  const hasUnstaged = rows.some(({ item }) => !item.stage);
  const columns = [...(hasUnstaged ? [undefined] : []), ...stages];
  return (
    <div className="remote-sample-board" tabIndex={0} role="group" aria-label={t("remote.preview.title")}>
      {columns.map((stage) => {
        const staged = rows.filter(({ item }) => item.stage === stage);
        return (
          <section key={stage ?? EVERYONE} className="remote-sample-column">
            <h4 className="remote-sample-heading">
              <StatusDot tone={stageTone(stages, stage)} />
              <span className="min-w-0 flex-1 truncate">
                {stage ?? t("remote.preview.noStage")}
              </span>
              <span className="font-mono text-subtle">{staged.length}</span>
            </h4>
            {staged.map((row) => (
              <SampleItem key={row.position} row={row} stages={stages} onMove={onMove}>
                <ItemFacts
                  item={row.item}
                  facts={[
                    row.item.id,
                    row.item.assignee,
                    row.item.due && formatDay(row.item.due),
                  ]}
                />
              </SampleItem>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function ListPreview({ rows, stages, onMove }: SampleViewProps) {
  return (
    <div className="remote-sample-rows">
      {rows.map((row) => (
        <SampleItem key={row.position} row={row} stages={stages} onMove={onMove}>
          <span className="flex items-center gap-2">
            <StatusDot tone={stageTone(stages, row.item.stage)} />
            <span className="remote-sample-title flex-1">{row.item.title}</span>
            {row.item.due && (
              <span className="font-mono text-sm text-subtle">
                {formatDay(row.item.due)}
              </span>
            )}
          </span>
          <span className="text-sm text-muted">
            {[row.item.id, row.item.stage, row.item.assignee]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </SampleItem>
      ))}
    </div>
  );
}

function TimelinePreview({
  rows,
  stages,
  onMove,
  items,
}: SampleViewProps & { items: PreviewItem[] }) {
  const t = useT();
  const timeline = measureTimeline(items);
  if (!timeline)
    return <p className="py-4 text-center text-muted">{t("remote.preview.noDates")}</p>;
  return (
    <div className="remote-sample-rows">
      <div className="flex justify-between font-mono text-sm text-subtle" aria-hidden>
        <span>{formatDay(timeline.first)}</span>
        <span>{formatDay(timeline.last)}</span>
      </div>
      {orderByStart(rows).map((row) => {
        const place = timeline.place(row.item);
        const period = readPeriod(row.item);
        return (
          <SampleItem key={row.position} row={row} stages={stages} onMove={onMove}>
            <ItemFacts
              item={row.item}
              facts={[
                period
                  ? [...new Set([period.first, period.last])].map(formatDay).join(" – ")
                  : t("remote.preview.noDate"),
                row.item.assignee,
              ]}
            />
            {place && (
              <span className="remote-sample-track" aria-hidden>
                <span
                  data-tone={stageTone(stages, row.item.stage)}
                  style={
                    {
                      marginInlineStart: `${place.offset * 100}%`,
                      width: `${place.length * 100}%`,
                    } as CSSProperties
                  }
                />
              </span>
            )}
          </SampleItem>
        );
      })}
    </div>
  );
}

function SamplePreview({ kind, sample }: { kind: Preview["kind"]; sample: Sample }) {
  const t = useT();
  const { items, original, assignee, setItems, setAssignee } = sample;
  const [stages, assignees] = [collectStages(original), collectAssignees(original)];
  const rows = items
    .map((item, position) => ({ item, position }))
    .filter(({ item }) => !assignee || item.assignee === assignee);
  const view = {
    rows,
    stages,
    onMove: (moved: number, stage: string) =>
      setItems(items.map((item, position) => (position === moved ? { ...item, stage } : item))),
  };
  return (
    <>
      <div className="flex items-center gap-2">
        {assignees.length > 1 && (
          <Select
            size="sm"
            label={t("remote.preview.assignee")}
            value={assignee}
            onChange={setAssignee}
            options={[EVERYONE, ...assignees].map((name) => ({
              value: name,
              label: name || t("remote.preview.everyone"),
            }))}
          />
        )}
        {items !== original && (
          <IconButton size="sm" label={t("remote.preview.restore")} onClick={() => setItems(original)}>
            <Undo2 />
          </IconButton>
        )}
      </div>
      {kind === "board" && <BoardPreview {...view} />}
      {kind === "list" && <ListPreview {...view} />}
      {kind === "timeline" && <TimelinePreview {...view} items={items} />}
      {stages.length > 1 && <p className="text-sm text-subtle">{t("remote.preview.hint")}</p>}
    </>
  );
}

export function useSample(original: PreviewItem[]) {
  const [items, setItems] = useState(original);
  const [assignee, setAssignee] = useState(EVERYONE);
  return { original, items, setItems, assignee, setAssignee };
}
type Sample = ReturnType<typeof useSample>;

export function OptionPreview({
  option,
  preview,
  sample,
}: {
  option: string;
  preview: Preview;
  sample: Sample;
}) {
  const t = useT();
  const [isTall, setTall] = useState(false);
  const title = `${t("remote.preview.title")}: ${option}`;
  return (
    <section className="remote-inset" aria-label={title}>
      <h3 className="text-sm font-medium text-muted">{title}</h3>
      {preview.kind === "markdown" && <Rich text={preview.content ?? ""} />}
      {preview.kind === "html" && (
        <>
          <iframe
            className="remote-preview-page"
            data-tall={isTall || undefined}
            title={title}
            sandbox=""
            srcDoc={preview.content}
          />
          <Button size="sm" onClick={() => setTall(!isTall)}>
            {t(isTall ? "remote.preview.shrink" : "remote.preview.enlarge")}
          </Button>
        </>
      )}
      {preview.kind !== "markdown" && preview.kind !== "html" && (
        <SamplePreview kind={preview.kind} sample={sample} />
      )}
    </section>
  );
}
