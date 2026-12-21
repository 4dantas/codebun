import { useEffect, useState, useSyncExternalStore } from "react";
import type { View } from "./app-chrome";

export type SidePanel = "orchestrator" | "usage";
type Layout = "phone" | "split" | "wide";

const splitScreen = globalThis.matchMedia?.("(min-width: 52rem)");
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

export function useWorkspaceLayout() {
  const layout = useSyncExternalStore(watchLayout, readLayout, (): Layout => "phone");
  const [view, setView] = useState<View>(layout === "phone" ? "sessions" : "agent");
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [selected, setSelected] = useState<SidePanel | null>();
  const { showSessions, sidePanel } = visiblePanels(layout, sessionsOpen, selected);
  const isDesktop = layout !== "phone";
  const toggleSessions = () => {
    if (layout === "split" && sidePanel) setSelected(null);
    setSessionsOpen(!showSessions);
  };
  const togglePanel = (panel: SidePanel) => setSelected(sidePanel === panel ? null : panel);
  useEffect(() => {
    if (!isDesktop) return;
    const toggleSidebar = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "b" ||
          event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      toggleSessions();
    };
    window.addEventListener("keydown", toggleSidebar);
    return () => window.removeEventListener("keydown", toggleSidebar);
  }, [layout, showSessions, sidePanel]);
  return { isDesktop, view: isDesktop ? "agent" as const : view, setView, showSessions, sidePanel, togglePanel, toggleSessions };
}
