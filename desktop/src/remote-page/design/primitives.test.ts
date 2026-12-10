import { expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, IconButton } from "./Button";
import { Menu, MenuList, Select, groupMenuSections, type MenuItem } from "./Menu";

const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const count = (text: string, part: string) => text.split(part).length - 1;

test("a loading Button stays focusable and says it is busy; a caller's aria-busy is kept", () => {
  const loading = html(createElement(Button, { loading: true }, "Save"));
  expect(loading).toContain('aria-disabled="true"');
  expect(loading).toContain('aria-busy="true"');
  expect(loading).not.toMatch(/\sdisabled=""/);
  expect(html(createElement(Button, { disabled: true }, "Save"))).toMatch(/\sdisabled=""/);
  expect(html(createElement(Button, { "aria-busy": true }, "Save"))).toContain('aria-busy="true"');
  const idle = html(createElement(Button, null, "Save"));
  expect(idle).not.toContain("aria-busy=");
  expect(idle).not.toContain("aria-disabled=");
});

test("IconButton keeps its name and pressed state while pending, and preserves native disabled", () => {
  const pending = html(createElement(IconButton, { label: "Refresh", type: "submit", active: true, loading: true }));
  expect(pending).toContain('aria-label="Refresh"');
  expect(pending).toContain('aria-pressed="true"');
  expect(pending).toContain('aria-disabled="true"');
  expect(pending).toContain('aria-busy="true"');
  expect(pending).toContain('data-pending="true"');
  expect(pending).toContain('type="button"');
  expect(pending).not.toMatch(/\sdisabled=""/);
  expect(pending).not.toMatch(/\sloading=/);
  const disabled = html(createElement(IconButton, { label: "Refresh", disabled: true, loading: true }));
  expect(disabled).toMatch(/\sdisabled=""/);
  const idle = html(createElement(IconButton, { label: "Refresh", "aria-busy": true }));
  expect(idle).toContain('aria-busy="true"');
  expect(idle).not.toContain("aria-disabled=");
  expect(html(createElement(IconButton, { label: "Send", type: "submit" }))).toContain('type="submit"');
});

test("Menu and Select tell assistive technology what is chosen", () => {
  const menu = html(
    createElement(MenuList, {
      label: "Things",
      onAction() {},
      items: [{ id: "a", label: "One", checked: true }, { id: "b", label: "Two", checked: false }, { id: "c", label: "Act" }],
    }),
  );
  expect(count(menu, 'role="menuitemradio"')).toBe(2);
  expect(menu).toContain('aria-checked="true"');
  expect(menu).toContain('aria-checked="false"');
  expect(count(menu, 'role="menuitem"')).toBe(1);
  const trigger: ReactElement<Record<string, unknown>> = createElement("button", {}, "Open");
  const closed = html(createElement(Menu, { trigger, items: [{ id: "a", label: "One" }] }));
  expect(closed).toContain('aria-haspopup="menu"');
  expect(closed).toContain('aria-expanded="false"');
  const options = [{ value: "opus", label: "Opus" }, { value: "haiku", label: "Haiku" }];
  const select = (value?: string, placeholder?: string) =>
    html(createElement(Select<string>, { label: "Model", options, value, placeholder, onChange() {} }));
  expect(select("opus")).toContain('aria-label="Model: Opus"');
  expect(select(undefined, "Choose")).toContain('aria-label="Model: Choose"');
  expect(select()).toContain('aria-label="Model"');
  expect(select("opus")).toContain('aria-haspopup="menu"');
});

test("menu items are grouped where a group starts and where radio items meet plain ones", () => {
  const shape = (items: MenuItem[]) =>
    groupMenuSections(items).map((section) => [section.heading ?? (section.separator ? "-" : ""), section.radio, section.items.map((item) => item.id).join("")]);
  expect(
    shape([
      { id: "a", label: "A", group: "Folders", checked: true },
      { id: "b", label: "B", checked: false },
      { id: "c", label: "C" },
      { id: "d", label: "D", group: "" },
      { id: "e", label: "E" },
    ]),
  ).toEqual([["Folders", true, "ab"], ["", false, "c"], ["-", false, "de"]]);
  expect(shape([])).toEqual([]);
});
