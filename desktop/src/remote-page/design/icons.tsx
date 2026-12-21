import { createContext, useContext, useSyncExternalStore, type ReactNode, type SVGProps } from "react";
import { cx } from "./cx";
import { currentIconPack, subscribeIconPack, type IconName } from "./icon-packs/store";

export const IconActive = createContext(false);

export interface IconProps
  extends Omit<SVGProps<SVGSVGElement>, "children" | "dangerouslySetInnerHTML"> {
  active?: boolean;
}

export type Icon = (props: IconProps) => ReactNode;

function icon(name: IconName): Icon {
  return function Icon({ active, className, ...props }) {
    const inherited = useContext(IconActive);
    const isActive = active ?? inherited;
    const pack = useSyncExternalStore(subscribeIconPack, currentIconPack, currentIconPack);
    const [line, bold] = pack.icons[name];
    return (
      <svg
        viewBox={pack.viewBox}
        aria-hidden={props["aria-label"] ? undefined : true}
        role={props["aria-label"] ? "img" : undefined}
        {...props}
        className={cx("icon", className)}
        data-pack={pack.id}
        data-weight={isActive ? "bold" : "line"}
        dangerouslySetInnerHTML={{ __html: isActive ? bold : line }}
      />
    );
  };
}

export const Archive = /* @__PURE__ */ icon("Archive");
export const ArrowDown = /* @__PURE__ */ icon("ArrowDown");
export const ArrowLeft = /* @__PURE__ */ icon("ArrowLeft");
export const ArrowUp = /* @__PURE__ */ icon("ArrowUp");
export const Bot = /* @__PURE__ */ icon("Bot");
export const Check = /* @__PURE__ */ icon("Check");
export const ChevronsUpDown = /* @__PURE__ */ icon("ChevronsUpDown");
export const Clock = /* @__PURE__ */ icon("Clock");
export const Copy = /* @__PURE__ */ icon("Copy");
export const Ellipsis = /* @__PURE__ */ icon("Ellipsis");
export const Folder = /* @__PURE__ */ icon("Folder");
export const FolderOpen = /* @__PURE__ */ icon("FolderOpen");
export const Gauge = /* @__PURE__ */ icon("Gauge");
export const History = /* @__PURE__ */ icon("History");
export const MessageSquareText = /* @__PURE__ */ icon("MessageSquareText");
export const Orchestrator = /* @__PURE__ */ icon("Orchestrator");
export const PanelLeft = /* @__PURE__ */ icon("PanelLeft");
export const Pause = /* @__PURE__ */ icon("Pause");
export const Pencil = /* @__PURE__ */ icon("Pencil");
export const Play = /* @__PURE__ */ icon("Play");
export const RefreshCw = /* @__PURE__ */ icon("RefreshCw");
export const Search = /* @__PURE__ */ icon("Search");
export const Square = /* @__PURE__ */ icon("Square");
export const SquarePen = /* @__PURE__ */ icon("SquarePen");
export const Star = /* @__PURE__ */ icon("Star");
export const Trash2 = /* @__PURE__ */ icon("Trash2");
export const Undo2 = /* @__PURE__ */ icon("Undo2");
export const X = /* @__PURE__ */ icon("X");
