import { Dropdown, Header, Separator } from "@heroui/react";
import type { ReactNode } from "react";
import { Check } from "./icons";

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

function renderMenuRows(items: MenuItem[], onAction: (item: MenuItem) => void) {
  return items.map((item) => (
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
}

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
        const rows = renderMenuRows(section.items, onAction);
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
