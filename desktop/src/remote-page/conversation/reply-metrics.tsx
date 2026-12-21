import { useRef } from "react";
import { Disclosure } from "@heroui/react";
import { useT } from "../i18n";
import {
  formatCompactNumber,
  formatUsd,
} from "../../../../src/presentation/format";
import { formatStepDuration } from "./activity-steps";
import "./reply-metrics.css";

export interface ReplyMetrics {
  durationMs?: number;
  firstTextMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  estimated: boolean;
  interrupted?: boolean;
  failed?: boolean;
}

const metricKeys = [
  "durationMs",
  "firstTextMs",
  "inputTokens",
  "outputTokens",
  "costUsd",
] as const;

const readMetric = (candidate: unknown) =>
  typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
    ? candidate
    : undefined;

export function readReplyMetrics(sender: unknown): ReplyMetrics | undefined {
  if (!sender || typeof sender !== "object") return undefined;
  const reply = (sender as { reply?: unknown }).reply;
  if (!reply || typeof reply !== "object") return undefined;
  const fields = reply as Record<string, unknown>;
  const metrics: ReplyMetrics = { estimated: fields.estimated === true };
  if (fields.interrupted === true) metrics.interrupted = true;
  if (fields.failed === true) metrics.failed = true;
  for (const key of metricKeys) metrics[key] = readMetric(fields[key]);
  return metrics.interrupted || metrics.failed || metricKeys.some((key) => metrics[key] !== undefined)
    ? metrics
    : undefined;
}

const MILLISECONDS_PER_SECOND = 1000;

function useMetricDetails(metrics: ReplyMetrics, model?: string) {
  const t = useT();
  const { durationMs, firstTextMs, inputTokens, outputTokens, costUsd } = metrics;
  const details = [
    model,
    firstTextMs !== undefined &&
      t("remote.reply.firstText", { duration: formatStepDuration(firstTextMs) }),
    outputTokens !== undefined && durationMs !== undefined && durationMs > 0 &&
      `${formatCompactNumber(outputTokens * MILLISECONDS_PER_SECOND / durationMs)} tokens/s`,
    inputTokens !== undefined &&
      t("remote.reply.inputTokens", { count: formatCompactNumber(inputTokens) }),
    outputTokens !== undefined &&
      t("remote.reply.outputTokens", { count: formatCompactNumber(outputTokens) }),
    costUsd !== undefined && formatUsd(costUsd),
  ].filter((text): text is string => !!text);
  const hasUsage = inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined;
  if (hasUsage && metrics.estimated) details.push(t("remote.reply.estimated"));
  return details;
}

function useTimingLabel({ durationMs, interrupted, failed }: ReplyMetrics) {
  const t = useT();
  if (durationMs === undefined)
    return failed ? t("remote.reply.failed") : interrupted && t("remote.reply.stopped");
  const key = failed ? "remote.reply.failedAfter" : interrupted ? "remote.reply.interrupted" : "remote.reply.duration";
  return t(key, { duration: formatStepDuration(durationMs) });
}

export function ReplyMetricsFooter({ metrics, model }: { metrics: ReplyMetrics; model?: string }) {
  const t = useT();
  const footer = useRef<HTMLElement>(null);
  const details = useMetricDetails(metrics, model);
  const timing = useTimingLabel(metrics);
  if (!details.length && !timing) return null;
  const label = t("remote.reply.metrics");
  const revealDetails = (isExpanded: boolean) => {
    if (!isExpanded) return;
    requestAnimationFrame(() => footer.current?.scrollIntoView({ block: "nearest" }));
  };
  return (
    <footer className="remote-reply-metrics" aria-label={label} ref={footer}>
      {details.length ? (
        <Disclosure onExpandedChange={revealDetails}>
          <Disclosure.Heading>
            <Disclosure.Trigger className="remote-metrics-trigger">
              {timing || label}
            </Disclosure.Trigger>
          </Disclosure.Heading>
          <Disclosure.Content>
            <Disclosure.Body className="remote-metrics-details">
              {details.map((text) => <span key={text}>{text}</span>)}
            </Disclosure.Body>
          </Disclosure.Content>
        </Disclosure>
      ) : timing}
    </footer>
  );
}
