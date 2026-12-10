import { afterEach, expect, spyOn, test } from "bun:test";
import type { SnapshotDelta } from "../../contracts/protocol";
import { events } from "./bridge";

const delta = (revision: number) => ({ revision }) as SnapshotDelta;
const reported = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => reported.mockClear());

test("every subscriber gets each event in order until it unsubscribes", () => {
  const { emit, on } = events();
  const first: number[] = [];
  const second: number[] = [];
  const stopFirst = on("snapshot", (payload) => first.push(payload.revision!));
  on("snapshot", (payload) => second.push(payload.revision!));
  emit("snapshot", delta(1));
  stopFirst();
  emit("snapshot", delta(2));
  expect(first).toEqual([1]);
  expect(second).toEqual([1, 2]);
});

test("an event nobody listens to yet is dropped: the page asks for the whole state on ready", () => {
  const { emit, on } = events();
  emit("snapshot", delta(1));
  const seen: number[] = [];
  on("snapshot", (payload) => seen.push(payload.revision!));
  emit("snapshot", delta(2));
  expect(seen).toEqual([2]);
});

test("a listener that throws is reported and does not stop the others", () => {
  const { emit, on } = events();
  const seen: number[] = [];
  on("snapshot", () => {
    throw new Error("broken listener");
  });
  on("snapshot", (payload) => seen.push(payload.revision!));
  emit("snapshot", delta(1));
  expect(seen).toEqual([1]);
  expect(reported).toHaveBeenCalledTimes(1);
});
