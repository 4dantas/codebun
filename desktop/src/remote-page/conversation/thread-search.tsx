import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Input } from "@heroui/react";
import { i18n, useT } from "../i18n";
import { IconButton } from "../design";
import { ArrowDown, ArrowUp, X } from "../design/icons";
import { searchText } from "../design/search";
import type { ThreadItem } from "./activity-steps";

export function useThreadSearch(conversationId: string, shown: boolean) {
  const [searchedId, setSearchedId] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const isOpen = searchedId === conversationId;
  const close = useCallback(() => setSearchedId(undefined), []);
  const toggle = () => setSearchedId(isOpen ? undefined : conversationId);
  useEffect(() => {
    if (!shown || !isOpen) close();
    if (!shown) return;
    const focusSearch = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" ||
          event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented ||
          document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setSearchedId(conversationId);
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [conversationId, shown, isOpen]);
  return { isOpen, input, toggle, close };
}

export function matchingMessageIds(items: ThreadItem[], query: string, locale = i18n.locale) {
  const needle = searchText(query, locale);
  if (!needle) return [];
  return items.flatMap((entry) => entry.kind === "message" && searchText(entry.message.text, locale).includes(needle)
    ? [entry.message.id] : []);
}

export function ThreadSearch({ search, items, end }: {
  search: ReturnType<typeof useThreadSearch>;
  items: ThreadItem[];
  end: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const locale = i18n.locale;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<number>();
  const matches = useMemo(() => matchingMessageIds(items, query, locale), [items, query, locale]);
  const position = Math.max(0, selected === undefined ? 0 : matches.indexOf(selected));
  const current = matches[position];
  const move = (step: number) => {
    if (matches.length) setSelected(matches[(position + step + matches.length) % matches.length]);
  };
  useLayoutEffect(() => {
    if (current === undefined) return;
    const thread = end.current?.parentElement;
    const message = thread?.querySelector(`[data-message="${current}"]`);
    if (!thread || !message) return;
    message.setAttribute("data-found", "");
    const bounds = message.getBoundingClientRect();
    const margin = Math.max(0, (thread.clientHeight - bounds.height) / 2);
    thread.scrollTop += bounds.top - thread.getBoundingClientRect().top - margin;
    return () => message.removeAttribute("data-found");
  }, [current, end]);
  return (
    <div className="remote-find" role="search" onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") search.close();
      if (event.key !== "Enter" || event.target !== search.input.current) return;
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }}>
      <Input ref={search.input} autoFocus type="search" value={query}
        aria-label={t("remote.findMessage")} placeholder={t("remote.findMessage")}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelected(undefined);
        }} />
      <output>{query.trim() && `${current === undefined ? 0 : position + 1}/${matches.length}`}</output>
      <IconButton size="sm" label={t("remote.previousMatch")} disabled={!matches.length} onClick={() => move(-1)}><ArrowUp /></IconButton>
      <IconButton size="sm" label={t("remote.nextMatch")} disabled={!matches.length} onClick={() => move(1)}><ArrowDown /></IconButton>
      <IconButton size="sm" label={t("remote.close")} onClick={search.close}><X /></IconButton>
    </div>
  );
}

export function useMessageShortcuts(end: RefObject<HTMLElement | null>, shown: boolean) {
  useEffect(() => {
    if (!shown) return;
    const jumpToMessage = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented ||
          event.isComposing || !["PageUp", "PageDown"].includes(event.key) ||
          document.querySelector('[aria-modal="true"]')) return;
      const thread = end.current?.parentElement;
      if (!thread) return;
      const messages = [...thread.querySelectorAll<HTMLElement>(".remote-bubble, .remote-reply")];
      const top = thread.getBoundingClientRect().top + Number.parseFloat(getComputedStyle(thread).paddingTop);
      const previous = event.key === "PageUp";
      const destination = previous
        ? messages.findLast((message) => message.getBoundingClientRect().top < top - 1)
        : messages.find((message) => message.getBoundingClientRect().top > top + 1);
      event.preventDefault();
      thread.scrollTop = destination
        ? thread.scrollTop + destination.getBoundingClientRect().top - top
        : previous ? 0 : thread.scrollHeight;
    };
    window.addEventListener("keydown", jumpToMessage);
    return () => window.removeEventListener("keydown", jumpToMessage);
  }, [end, shown]);
}
