import { useMenuState } from "./menu-state";
import { Popover } from "@heroui/react";
import { ChevronsUpDown } from "./icons";
import {
  cloneElement,
  useId,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Button } from "./Button";
import { cx } from "./cx";
import type { Align, Side } from "./placement";

import { MenuList, type MenuItem } from "./MenuList";
export { MenuList, groupMenuSections, type MenuItem } from "./MenuList";

const placement = (side: Side, align: Align) =>
  (align === "center"
    ? side
    : side === "left" || side === "right"
      ? `${side} ${align === "start" ? "top" : "bottom"}`
      : `${side} ${align}`) as "bottom" | "bottom start" | "right top";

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
  const { popover, anchor, open, changeOpen } = useMenuState(menuId, items, onOpenChange);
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
