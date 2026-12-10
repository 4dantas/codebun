import { Dropdown, Header, Popover, Separator } from "@heroui/react";
import { Check, ChevronsUpDown } from "./icons";
import {
  cloneElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Button } from "./Button";
import { cx } from "./cx";
import type { Align, Side } from "./placement";

export interface MenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  group?: string;
  onSelect?: () => unknown;
}

export function groupMenuSections(items: MenuItem[]) {
  const sections: {
    heading?: string;
    separator: boolean;
    radio: boolean;
    items: MenuItem[];
  }[] = [];
  for (const item of items) {
    const radio = item.checked !== undefined;
    const last = sections.at(-1);
    if (last && item.group === undefined && last.radio === radio)
      last.items.push(item);
    else
      sections.push({
        heading: item.group || undefined,
        separator: item.group === "",
        radio,
        items: [item],
      });
  }
  return sections;
}

const itemKey = (id: string) => encodeURIComponent(id);

const placement = (side: Side, align: Align) =>
  (align === "center"
    ? side
    : side === "left" || side === "right"
      ? `${side} ${align === "start" ? "top" : "bottom"}`
      : `${side} ${align}`) as "bottom" | "bottom start" | "right top";

export function MenuList({
  items,
  label,
  labelledBy,
  onAction,
}: {
  items: MenuItem[];
  label?: string;
  labelledBy?: string;
  onAction: (item: MenuItem) => void;
}) {
  return (
    <Dropdown.Menu
      aria-label={label}
      aria-labelledby={label ? undefined : labelledBy}
      autoFocus="first"
      shouldCloseOnSelect={false}
      className="dropdown__menu"
    >
      {groupMenuSections(items).flatMap((section) => {
        const rows = section.items.map((item) => (
          <Dropdown.Item
            key={itemKey(item.id)}
            id={itemKey(item.id)}
            textValue={item.label}
            isDisabled={item.disabled}
            variant={item.danger ? "danger" : "default"}
            onAction={() => onAction(item)}
          >
            {item.icon && (
              <span className="flex shrink-0 text-muted">{item.icon}</span>
            )}
            <span data-slot="label" className="min-w-0 flex-1 truncate">
              {item.label}
            </span>
            {item.hint && (
              <span className="max-w-56 truncate font-mono text-sm text-muted">
                {item.hint}
              </span>
            )}
            {item.checked && (
              <Check className="size-3.5 shrink-0 text-accent" />
            )}
          </Dropdown.Item>
        ));
        const first = section.items[0]!;
        const body =
          section.radio || section.heading ? (
            <Dropdown.Section
              key={`${itemKey(first.id)}:section`}
              aria-label={section.heading ? undefined : (label ?? first.label)}
              selectionMode={section.radio ? "single" : undefined}
              selectedKeys={
                section.radio
                  ? section.items
                      .filter((item) => item.checked)
                      .map((item) => itemKey(item.id))
                  : undefined
              }
            >
              {section.heading && <Header>{section.heading}</Header>}
              {rows}
            </Dropdown.Section>
          ) : (
            rows
          );
        return section.separator
          ? [<Separator key={`${itemKey(first.id)}:separator`} />, body]
          : [body];
      })}
    </Dropdown.Menu>
  );
}

export function Menu({
  trigger,
  items,
  onSelect,
  onOpenChange,
  side = "bottom",
  align = "start",
  matchWidth,
  id,
  label,
}: {
  trigger: ReactElement<Record<string, unknown>>;
  items: MenuItem[];
  onSelect?: (id: string) => unknown;
  onOpenChange?: (open: boolean) => void;
  side?: Side;
  align?: Align;
  role?: "menu" | "listbox";
  matchWidth?: boolean;
  id?: string;
  label?: string;
}) {
  const generated = useId();
  const menuId = id ?? generated;
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const anchor = useMemo(
    () => ({
      get current() {
        return document.querySelector(
          `[data-menu-trigger="${CSS.escape(menuId)}"]`,
        );
      },
    }),
    [menuId],
  );
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const isOpenRef = useRef(false);
  const changeOpen = (next: boolean) => {
    if (isOpenRef.current === next) return;
    isOpenRef.current = next;
    setOpen(next);
    onOpenChangeRef.current?.(next);
  };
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
  }, [open, anchor]);

  const triggerOnClick = trigger.props.onClick as
    ((event: MouseEvent) => void) | undefined;
  const triggerId =
    (trigger.props.id as string | undefined) ?? `${menuId}-trigger`;
  return (
    <>
      {cloneElement(trigger, {
        id: triggerId,
        "data-menu-trigger": menuId,
        "aria-haspopup": "menu",
        "aria-expanded": open,
        onClick: (event: MouseEvent) => {
          triggerOnClick?.(event);
          if (!event.defaultPrevented) changeOpen(!open);
        },
      })}
      <Popover.Content
        ref={popover}
        triggerRef={anchor}
        isOpen={open}
        onOpenChange={changeOpen}
        isNonModal
        placement={placement(side, align)}
        offset={4}
        className="dropdown__popover"
        style={matchWidth ? { minWidth: "var(--trigger-width)" } : undefined}
      >
        <div
          onKeyDownCapture={(event) => {
            if (event.key !== "Tab") return;
            event.preventDefault();
            event.stopPropagation();
            changeOpen(false);
          }}
        >
          <MenuList
            items={items}
            label={label}
            labelledBy={triggerId}
            onAction={(item) => {
              const itemKeepsOpen = item.onSelect?.() === false;
              const menuKeepsOpen = onSelect?.(item.id) === false;
              if (!itemKeepsOpen && !menuKeepsOpen) changeOpen(false);
            }}
          />
        </div>
      </Popover.Content>
    </>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  label,
  placeholder,
  size = "md",
  className,
  disabled,
}: {
  value: T | undefined;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  label: string;
  placeholder?: string;
  size?: "sm" | "md";
  className?: string;
  disabled?: boolean;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <Menu
      label={label}
      matchWidth
      onSelect={(id) => onChange(id as T)}
      items={options.map((option) => ({
        id: option.value,
        label: option.label,
        hint: option.hint,
        icon: option.icon,
        disabled: option.disabled,
        checked: option.value === value,
      }))}
      trigger={
        <Button
          size={size}
          disabled={disabled}
          aria-label={[label, current?.label ?? placeholder]
            .filter(Boolean)
            .join(": ")}
          icon={current?.icon}
          className={cx("justify-start font-normal", className)}
        >
          <span
            className={cx(
              "min-w-0 flex-1 truncate text-left",
              !current && "text-subtle",
            )}
          >
            {current?.label ?? placeholder}
          </span>
          <ChevronsUpDown className="size-3 shrink-0 text-subtle" />
        </Button>
      }
    />
  );
}
