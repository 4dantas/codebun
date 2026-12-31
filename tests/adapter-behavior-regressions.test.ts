import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpRequestHandler } from "../src/adapters/engines/acp-requests";
import { AcpSessionState } from "../src/adapters/engines/acp-state";
import { aggregateMetrics, type MetricsEvent } from "../src/adapters/metrics";
import { t } from "../src/i18n/core";

test("ACP dispatches file reads only for string method names", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codebun-acp-dispatch-"));
  try {
    const path = join(directory, "notes.txt");
    await writeFile(path, "example\n");
    const dispatch = acpRequestHandler({ engine: "cursor", name: "Cursor" }, {
      options: {
        actorId: "fixture",
        cwd: directory,
        originCwd: directory,
        roots: [directory],
        mode: "code",
        instructions: "",
      },
      sink: { emit() {}, ask: async () => ({ allow: false }) },
      acpState: new AcpSessionState(),
    });
    const malformedRequest = JSON.parse('{"method":["fs/read_text_file"]}');
    await expect(dispatch(malformedRequest.method, { path })).rejects.toThrow(
      t("cursor.capability", { method: "fs/read_text_file" }),
    );
    await expect(dispatch("hasOwnProperty", { path })).rejects.toThrow(
      t("cursor.capability", { method: "hasOwnProperty" }),
    );
    await expect(dispatch("fs/read_text_file", { path })).resolves.toEqual({
      content: "example\n",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const metricsInput = { conversations: [], tasks: [] };

function storedEvent(kind: unknown, payload: unknown, eventId: number) {
  return {
    id: eventId,
    conversationId: "conversation",
    actorId: "actor",
    kind,
    data: payload,
    at: "2026-11-10T12:00:00Z",
  } as MetricsEvent;
}

test.each([["__proto__"], ["hasOwnProperty"], [["bridge"]]])(
  "performance aggregation ignores unknown sample kind %j",
  (kind) => {
    const events = [
      storedEvent("performance", { projectId: "project", kind, recovered: true }, 1),
      storedEvent("performance", { projectId: "project", kind: "bridge", recovered: false }, 2),
    ];
    expect(aggregateMetrics({ ...metricsInput, events }).performance).toMatchObject({
      bridgeFailures: 1,
      bridgeRecoveries: 0,
    });
  },
);

test.each([["__proto__"], ["hasOwnProperty"], [["error"]]])(
  "metrics aggregation ignores unknown event kind %j",
  (kind) => {
    const payload = { projectId: "project", version: 2 };
    const events = [storedEvent(kind, payload, 1), storedEvent("error", payload, 2)];
    expect(aggregateMetrics({ ...metricsInput, events }).errors).toBe(1);
  },
);
