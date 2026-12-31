import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MenuItem } from "./MenuList";

type PopoverRef = RefObject<HTMLDivElement | null>;

function watchAnchor(element: Element, popover: PopoverRef, changeOpen: (open: boolean) => void, frame: number) {
  const anchorPosition = () => {
    const { left, top, width } = element.getBoundingClientRect();
    return `${left},${top},${width}`;
  };
  const placedPosition = anchorPosition();
  const closeOnOutsidePointer = (event: Event) => {
    const target = event.target as Node;
    if (!popover.current?.contains(target) && !element.contains(target))
      changeOpen(false);
  };
  const closeWhenAnchorMoves = (event: Event) => {
    if (
      event.target instanceof Node &&
      popover.current?.contains(event.target)
    )
      return;
    if (anchorPosition() !== placedPosition) changeOpen(false);
  };
  addEventListener("pointerdown", closeOnOutsidePointer, true);
  addEventListener("resize", closeWhenAnchorMoves);
  addEventListener("scroll", closeWhenAnchorMoves, true);
  return () => {
    cancelAnimationFrame(frame);
    removeEventListener("pointerdown", closeOnOutsidePointer, true);
    removeEventListener("resize", closeWhenAnchorMoves);
    removeEventListener("scroll", closeWhenAnchorMoves, true);
  };
}

function useMenuFocus(open: boolean, popover: PopoverRef, items: MenuItem[]) {
  const focusFirst = () =>
    (
      popover.current?.querySelector<HTMLElement>(
        '[aria-checked="true"]:not([aria-disabled="true"])',
      ) ??
      popover.current?.querySelector<HTMLElement>(
        '[role^="menuitem"]:not([aria-disabled="true"])',
      )
    )?.focus();

  const itemLayout = items
    .map((item) => `${item.id}${item.disabled ? "!" : ""}`)
    .join("\n");
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        !popover.current?.contains(active) ||
        active?.matches('[aria-disabled="true"]')
      )
        focusFirst();
    });
    return () => cancelAnimationFrame(frame);
  }, [itemLayout]);

  return focusFirst;
}

function useMenuAnchor(menuId: string) {
  return useMemo(
    () => ({
      get current() {
        return document.querySelector(
          `[data-menu-trigger="${CSS.escape(menuId)}"]`,
        );
      },
    }),
    [menuId],
  );
}

export function useMenuState(menuId: string, items: MenuItem[], onOpenChange?: (open: boolean) => void) {
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const anchor = useMenuAnchor(menuId);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const isOpenRef = useRef(false);
  const changeOpen = (next: boolean) => {
    if (isOpenRef.current === next) return;
    isOpenRef.current = next;
    setOpen(next);
    onOpenChangeRef.current?.(next);
  };
  const focusFirst = useMenuFocus(open, popover, items);
  const wasOpen = useRef(false);
  useEffect(() => {
    const element = anchor.current;
    if (!open) {
      if (
        wasOpen.current &&
        (!document.activeElement || document.activeElement === document.body)
      )
        (element as HTMLElement | null)?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    const frame = requestAnimationFrame(focusFirst);
    if (!element) return () => cancelAnimationFrame(frame);
    return watchAnchor(element, popover, changeOpen, frame);
  }, [open, anchor]);

  return { popover, anchor, open, changeOpen };
}
