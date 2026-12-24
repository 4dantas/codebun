import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  DeliveryUsage,
  readStoredDelivery,
} from "../src/adapters/storage/stored-delivery";

function usageDatabase() {
  const database = new Database(":memory:");
  database.run(
    "CREATE TABLE events(id INTEGER PRIMARY KEY, actor_id TEXT, kind TEXT, payload_json TEXT)",
  );
  const record = (actorId: string, payload: unknown) =>
    database.run("INSERT INTO events(actor_id,kind,payload_json) VALUES(?,'usage',?)", [
      actorId,
      JSON.stringify(payload),
    ]);
  return { database, record };
}

test("usage follows later events, splits by model and skips records without tokens", () => {
  const { database, record } = usageDatabase();
  record("task", { delta: {} });
  record("task", { delta: "oops" });
  const usage = new DeliveryUsage(database);
  expect(usage.read(["task"]).get("task")).toEqual({});
  record("task", { delta: { inputTokens: 10, outputTokens: 1 } });
  record("task", {
    delta: { inputTokens: 100 },
    models: { opus: { inputTokens: 40 }, sonnet: { inputTokens: 60 } },
  });
  record("other", { delta: { inputTokens: 7 } });
  const read = usage.read(["task", "other"]);
  const inputByModel = (taskId: string) =>
    Object.fromEntries(
      Object.entries(read.get(taskId)!).map(([model, { inputTokens }]) => [model, inputTokens]),
    );
  expect(inputByModel("task")).toEqual({ "": 10, opus: 40, sonnet: 60 });
  expect(inputByModel("other")).toEqual({ "": 7 });
});

test("a malformed stored outcome does not break the others", () => {
  const fields = (...values: unknown[]) => JSON.stringify(values);
  expect(readStoredDelivery({ id: "a", fields: fields("implement", null, "m", 1, "applied", "success") })).toEqual([]);
  const [delivery] = readStoredDelivery({
    id: "b",
    fields: fields("implement", "codex", "m", 1, "applied", "success", null, "skipped-tests"),
  });
  expect(delivery?.outcome?.taint).toBeUndefined();
});
