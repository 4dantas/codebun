import { expect, test } from "bun:test";
import { visiblePanels } from "./workspace-layout";

test("phones keep just the selected tab even when resizing from a desktop with panels open", () => {
  expect(visiblePanels("phone", true, "usage")).toEqual({ showSessions: false, sidePanel: null });
});

test("intermediate widths alternate the two side panels and leave room for the conversation", () => {
  expect(visiblePanels("split", true)).toEqual({ showSessions: true, sidePanel: null });
  expect(visiblePanels("split", true, "usage")).toEqual({ showSessions: false, sidePanel: "usage" });
  expect(visiblePanels("split", true, null)).toEqual({ showSessions: true, sidePanel: null });
});

test("wide windows open with both panels and respect closing either one", () => {
  expect(visiblePanels("wide", true)).toEqual({ showSessions: true, sidePanel: "orchestrator" });
  expect(visiblePanels("wide", true, null)).toEqual({ showSessions: true, sidePanel: null });
  expect(visiblePanels("wide", false, "usage")).toEqual({ showSessions: false, sidePanel: "usage" });
});
