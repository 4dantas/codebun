import { beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { registerDictionary } from "../i18n";
import { pt } from "../i18n/dictionary.pt";
import { readReplyMetrics, ReplyMetricsFooter, type ReplyMetrics } from "./reply-metrics";

beforeAll(() => registerDictionary("pt", pt));

const render = (metrics: ReplyMetrics) =>
  renderToStaticMarkup(<ReplyMetricsFooter metrics={metrics} />);

test("reply metrics are read tolerantly from the sender", () => {
  expect(readReplyMetrics(undefined)).toBeUndefined();
  expect(readReplyMetrics({ name: "Eva" })).toBeUndefined();
  expect(readReplyMetrics({ reply: "fast" })).toBeUndefined();
  expect(readReplyMetrics({ reply: { durationMs: "12", costUsd: -1, estimated: true } })).toBeUndefined();
  expect(
    readReplyMetrics({ reply: { durationMs: 12_000, inputTokens: 1200, outputTokens: Number.NaN, estimated: "yes" } }),
  ).toEqual({
    durationMs: 12_000,
    firstTextMs: undefined,
    inputTokens: 1200,
    outputTokens: undefined,
    costUsd: undefined,
    estimated: false,
  });
});

test("the reply timing reveals usage on demand", () => {
  const metrics: ReplyMetrics = {
    durationMs: 12_000,
    firstTextMs: 800,
    inputTokens: 1200,
    outputTokens: 340,
    costUsd: 0.03,
    estimated: true,
  };
  const markup = render(metrics);
  expect(markup).toContain('aria-label="Métricas da resposta"');
  expect(markup).toContain('aria-expanded="false"');
  expect(markup).toContain("Respondeu em 12s");
  expect(markup).toContain("1º texto em 800ms");
  expect(markup).toContain("tokens de entrada");
  expect(markup).toContain("340 tokens de saída");
  expect(markup).toContain("US$");
  expect(markup).toContain("estimado");
});

test("timing without additional details needs no toggle", () => {
  const markup = render({ durationMs: 1000, estimated: false });
  expect(markup).toContain("Respondeu em 1s");
  expect(markup).not.toContain("<button");
  expect(render({ estimated: false })).toBe("");
});

test("partial replies retain an interruption label even without timing", () => {
  const metrics = readReplyMetrics({ reply: { durationMs: 2000, interrupted: true } });
  expect(render(metrics!)).toContain("Interrompida após 2s");
  const untimed = readReplyMetrics({ reply: { interrupted: true } });
  expect(render(untimed!)).toContain("Resposta interrompida");
});

test("a failed reply says it failed instead of claiming an interruption", () => {
  expect(render(readReplyMetrics({ reply: { durationMs: 2000, failed: true } })!)).toContain("Falhou após 2s");
  expect(render(readReplyMetrics({ reply: { failed: true } })!)).toContain("Falhou");
});
