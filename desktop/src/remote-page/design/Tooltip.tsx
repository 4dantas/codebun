import { Tooltip as HeroTooltip } from "@heroui/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Side } from "./placement";

let dismissCurrent: (() => void) | undefined;

export function Tooltip({
  content,
  side = "top",
  children,
}: {
  content: ReactNode;
  side?: Side;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const target = useMemo(
    () => ({
      get current() {
        return anchor.current?.firstElementChild ?? null;
      },
    }),
    [],
  );
  const timer = useRef(0);
  const describe = useDescription(target);
  const { hovered, focused, hide, show, leave } = useTooltipVisibility(timer, setOpen);
  useEscapeDismissal(open, focused, anchor, hide);
  return (
    <span
      ref={anchor}
      className="contents"
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        hovered.current = true;
        show(350);
      }}
      onPointerLeave={leave}
      onFocus={(event) => {
        if (!event.target.matches(":focus-visible")) return;
        focused.current = true;
        show(0);
      }}
      onBlur={() => {
        focused.current = false;
        if (!hovered.current) hide();
      }}
      onPointerDown={() => {
        focused.current = false;
        hide();
      }}
    >
      {children}
      {open && (
        <HeroTooltip
          isOpen
          onOpenChange={(next) => next || hide()}
          delay={0}
          closeDelay={0}
        >
          <HeroTooltip.Content
            ref={describe}
            triggerRef={target}
            placement={side}
            offset={6}
            className="pointer-events-auto flex items-center gap-2"
            onMouseEnter={() => {
              hovered.current = true;
              clearTimeout(timer.current);
            }}
            onMouseLeave={leave}
          >
            <span className="min-w-0">{content}</span>
          </HeroTooltip.Content>
        </HeroTooltip>
      )}
    </span>
  );
}

function useDescription(target: React.RefObject<Element | null>) {
  const describedRef = useRef<{ element: Element; id: string } | null>(null);
  return useCallback(
    (hint: HTMLDivElement | null) => {
      const previous = describedRef.current;
      if (previous) {
        const remaining =
          previous.element
            .getAttribute("aria-describedby")
            ?.split(/\s+/)
            .filter((id) => id && id !== previous.id) ?? [];
        if (remaining.length)
          previous.element.setAttribute(
            "aria-describedby",
            remaining.join(" "),
          );
        else previous.element.removeAttribute("aria-describedby");
        describedRef.current = null;
      }
      const element = target.current;
      if (!hint?.id || !element) return;
      const descriptions =
        element
          .getAttribute("aria-describedby")
          ?.split(/\s+/)
          .filter(Boolean) ?? [];
      element.setAttribute(
        "aria-describedby",
        [...descriptions, hint.id].join(" "),
      );
      describedRef.current = { element, id: hint.id };
    },
    [target],
  );
}

function useTooltipVisibility(timer: React.RefObject<number>, setOpen: (open: boolean) => void) {
  const hovered = useRef(false);
  const focused = useRef(false);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    if (dismissCurrent === hide) dismissCurrent = undefined;
  }, []);
  const show = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (dismissCurrent !== hide) dismissCurrent?.();
      dismissCurrent = hide;
      setOpen(true);
    }, delay);
  };
  const leave = () => {
    hovered.current = false;
    clearTimeout(timer.current);
    if (!focused.current) timer.current = window.setTimeout(hide, 100);
  };
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (dismissCurrent === hide) dismissCurrent = undefined;
    },
    [hide],
  );
  return { hovered, focused, hide, show, leave };
}

function useEscapeDismissal(
  open: boolean,
  focused: React.RefObject<boolean>,
  anchor: React.RefObject<HTMLSpanElement | null>,
  hide: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (focused.current && anchor.current?.contains(document.activeElement)) {
        event.preventDefault();
        event.stopPropagation();
      }
      hide();
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [open, hide]);
}
