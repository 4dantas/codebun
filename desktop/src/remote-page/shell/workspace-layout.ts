import { isCommandKey } from "./keyboard-shortcuts";
import { useEffect, useState, useSyncExternalStore } from "react";

export type SidePanel = "orchestrator" | "usage";
export type View = "agent" | "sessions" | SidePanel;
type Layout = "phone" | "split" | "wide";
type WorkspaceSelection = { scopeId: string; view: View; panel?: SidePanel | null };

const splitScreen = globalThis.matchMedia?.(
  "(min-width: 52rem) and (pointer: fine), (min-width: 52rem) and (min-height: 30rem)",
);
const wideScreen = globalThis.matchMedia?.("(min-width: 76rem)");

function watchLayout(listener: () => void) {
  splitScreen?.addEventListener("change", listener);
  wideScreen?.addEventListener("change", listener);
  return () => {
    splitScreen?.removeEventListener("change", listener);
    wideScreen?.removeEventListener("change", listener);
  };
}

function readLayout(): Layout {
  if (wideScreen?.matches) return "wide";
  return splitScreen?.matches ? "split" : "phone";
}

export function visiblePanels(layout: Layout, sessionsOpen: boolean, selected?: SidePanel | null) {
  const panel = selected === undefined && layout === "wide" ? "orchestrator" : selected;
  return {
    showSessions: sessionsOpen && (layout === "wide" || (layout === "split" && !panel)),
    sidePanel: layout === "phone" ? null : panel ?? null,
  };
}

export function followWorkspace(selection: WorkspaceSelection, scopeId: string): WorkspaceSelection {
  if (selection.scopeId === scopeId) return selection;
  return {
    scopeId,
    view: selection.view === "orchestrator" ? "agent" : selection.view,
    panel: selection.panel === "usage" ? "usage" : null,
  };
}

export function visibleView(layout: Layout, selected: View, isWelcome: boolean): View {
  if (layout !== "phone") return "agent";
  return isWelcome ? "sessions" : selected;
}

export function useWorkspaceLayout(scopeId: string, isWelcome: boolean) {
  const layout = useSyncExternalStore(watchLayout, readLayout, (): Layout => "phone");
  const [selection, setSelection] = useState<WorkspaceSelection>({ scopeId, view: "agent" });
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const current = followWorkspace(selection, scopeId);
  if (current !== selection) setSelection(current);
  const setView = (view: View) => setSelection((previous) => ({ ...previous, view }));
  const setSelected = (panel: SidePanel | null) => setSelection((previous) => ({ ...previous, panel }));
  const { showSessions, sidePanel } = visiblePanels(layout, sessionsOpen, current.panel);
  const isDesktop = layout !== "phone";
  const toggleSessions = () => {
    if (layout === "split" && sidePanel) setSelected(null);
    setSessionsOpen(!showSessions);
  };
  const togglePanel = (panel: SidePanel) => setSelected(sidePanel === panel ? null : panel);
  useEffect(() => {
    if (!isDesktop) return;
    const toggleSidebar = (event: KeyboardEvent) => {
      if (!isCommandKey(event, "b")) return;
      event.preventDefault();
      toggleSessions();
    };
    window.addEventListener("keydown", toggleSidebar);
    return () => window.removeEventListener("keydown", toggleSidebar);
  }, [layout, showSessions, sidePanel]);
  const view = visibleView(layout, current.view, isWelcome);
  return { isDesktop, view, setView, showSessions, sidePanel, togglePanel, toggleSessions };
}
