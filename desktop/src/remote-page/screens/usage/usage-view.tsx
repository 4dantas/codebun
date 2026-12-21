import { Card, Label, ProgressBar } from "@heroui/react";
import type { AgentUsage, UsageWindow } from "../../../contracts/protocol";
import { call, useSnapshot } from "../../host/store";
import { i18n, useT } from "../../i18n";
import {
  EmptyState,
  EngineMark,
  IconButton,
  Problem,
  Tile,
  UsageArt,
  agentName,
} from "../../design";
import { RefreshCw } from "../../design/icons";
import {
  percent as percentText,
  usageLevel,
  sumUsage,
  usedPercent,
} from "./format";
import {
  formatCompactNumber,
  formatDateTime,
  formatUsd,
} from "../../../../../src/presentation/format";
import { useExclusiveAction } from "../../host/exclusive-action";

const usageTotalCards = [
  { key: "costUsd", label: "remote.cost", wide: true },
  { key: "inputTokens", label: "remote.input", wide: false },
  { key: "outputTokens", label: "remote.output", wide: false },
] as const;

function UsageTotals({ rows }: { rows: Parameters<typeof sumUsage>[0] }) {
  const t = useT();
  return (
    <dl className="remote-stats">
      {usageTotalCards.map(({ key, label, wide }) => {
        const total = sumUsage(rows, key);
        const format = key === "costUsd" ? formatUsd : formatCompactNumber;
        return (
          <Card key={key} data-wide={wide || undefined}>
            <dt>{t(label)}</dt>
            <dd>
              {total.value === undefined
                ? "—"
                : format(total.value, i18n.locale) + (total.partial ? "+" : "")}
            </dd>
          </Card>
        );
      })}
    </dl>
  );
}

export function UsageWindowMeter({ usageWindow }: { usageWindow: UsageWindow }) {
  const isOverLimit =
    Number.isFinite(usageWindow.usedPercent) && usageWindow.usedPercent! > 100;
  const percent = isOverLimit ? 100 : usedPercent(usageWindow);
  const level = percent === undefined ? "ok" : usageLevel(percent);
  return (
    <div>
      {percent === undefined ? (
        <p className="flex justify-between gap-2 text-md">
          <span>{usageWindow.name}</span>
          <span className="font-mono">—</span>
        </p>
      ) : (
        <ProgressBar
          value={percent}
          valueLabel={`${isOverLimit ? usageWindow.usedPercent : percentText(percent, i18n.locale)}%`}
          color={
            level === "error"
              ? "danger"
              : level === "warning"
                ? "warning"
                : "accent"
          }
        >
          <Label>{usageWindow.name}</Label>
          <ProgressBar.Output />
          <ProgressBar.Track>
            <ProgressBar.Fill />
          </ProgressBar.Track>
        </ProgressBar>
      )}
      {usageWindow.resetsAt && (
        <p className="mt-1 text-sm text-muted">
          {formatDateTime(usageWindow.resetsAt, i18n.locale) ||
            usageWindow.resetsAt}
        </p>
      )}
    </div>
  );
}

function UsageReportCard({ report }: { report: AgentUsage }) {
  const t = useT();
  return (
    <Card>
      <Card.Header className="remote-head">
        <Tile>
          <EngineMark engine={report.engine} size={18} />
        </Tile>
        <div className="min-w-0 flex-1">
          <Card.Title className="truncate">
            {agentName(report.engine)}
          </Card.Title>
          {report.engine === "cursor" && report.status !== "available" && (
            <a href="https://cursor.com/dashboard/usage" target="_blank" rel="noreferrer" className="inline-flex min-h-(--touch-target) items-center text-md underline">
              {t("remote.cursorDashboard")}
            </a>
          )}
          {report.summary && (
            <Card.Description>{report.summary}</Card.Description>
          )}
        </div>
      </Card.Header>
      {report.windows.length > 0 && (
        <Card.Content className="gap-4">
          {report.windows.map((usageWindow, index) => (
            <UsageWindowMeter key={index} usageWindow={usageWindow} />
          ))}
        </Card.Content>
      )}
    </Card>
  );
}

export function Usage({ disabled, embedded }: { disabled: boolean; embedded?: boolean }) {
  const t = useT();
  const snapshot = useSnapshot();
  const { busy, error, run } = useExclusiveAction();
  const rows = Object.entries(snapshot.usage).map(([id, usage]) => ({
    id,
    usage,
  }));
  return (
    <div className="remote-scroll">
      <div className="remote-head">
        <div className="min-w-0 flex-1">
          {!embedded && <h2 className="text-xl font-medium">{t("remote.usage")}</h2>}
          <p className="text-md text-muted">{t("remote.usageHint")}</p>
        </div>
        <IconButton
          label={t("projects.refresh")}
          disabled={disabled || snapshot.usageLoading}
          loading={busy || snapshot.usageLoading}
          onClick={() => void run(() => call("usageRefresh"))}
        >
          <RefreshCw />
        </IconButton>
      </div>
      <Problem text={error} />
      <UsageTotals rows={rows} />
      {!rows.length && !snapshot.usageReports.length && (
        <EmptyState
          compact
          className="remote-empty"
          illustration={<UsageArt />}
          title={t("remote.noUsage")}
        />
      )}
      {snapshot.usageReports.map((report) => (
        <UsageReportCard key={report.engine} report={report} />
      ))}
    </div>
  );
}
