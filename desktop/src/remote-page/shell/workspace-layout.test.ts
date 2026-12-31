import { expect, test } from "bun:test";
import { getWorkspaceScopeId, MACHINE_WORKSPACE_ID } from "../../../../src/domain/workspace-scope";
import { followWorkspace, visiblePanels, visibleView } from "./workspace-layout";

test("switching projects closes the default and manually opened orchestrator until reopened", () => {
  for (const panel of [undefined, "orchestrator"] as const) {
    const first = { scopeId: "first", view: "agent", panel } as const;
    expect(visiblePanels("wide", true, first.panel).sidePanel).toBe("orchestrator");
    const other = followWorkspace(first, "other");
    expect(visiblePanels("wide", true, other.panel).sidePanel).toBeNull();
    expect(followWorkspace(other, "first").panel).toBeNull();
  }
});

test("switching projects leaves Usage open and returns the phone orchestrator to chat", () => {
  const selection = { scopeId: "first", view: "orchestrator", panel: "usage" } as const;
  expect(followWorkspace(selection, "other")).toEqual({ scopeId: "other", view: "agent", panel: "usage" });
});

test("changing roots keeps the orchestrator in one project but closes it between independent sessions", () => {
  for (const id of ["project", MACHINE_WORKSPACE_ID]) {
    const first = getWorkspaceScopeId({ id, activeRootId: "first" });
    const second = getWorkspaceScopeId({ id, activeRootId: "second" });
    const selection = { scopeId: first, view: "agent", panel: "orchestrator" } as const;
    expect(followWorkspace(selection, second).panel).toBe(id === MACHINE_WORKSPACE_ID ? null : "orchestrator");
  }
});

test("phones show the session picker while the computer has no open conversation", () => {
  expect(visibleView("phone", "agent", true)).toBe("sessions");
  expect(visibleView("phone", "agent", false)).toBe("agent");
  expect(visibleView("phone", "sessions", false)).toBe("sessions");
});

test("phone panels fill the screen without replacing the chat on larger devices", () => {
  for (const view of ["sessions", "usage", "orchestrator"] as const) {
    expect(visibleView("phone", view, false)).toBe(view);
    expect(visibleView("split", view, false)).toBe("agent");
    expect(visibleView("wide", view, false)).toBe("agent");
  }
});

test("phones show only the selected view even when resizing from a desktop with panels open", () => {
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
