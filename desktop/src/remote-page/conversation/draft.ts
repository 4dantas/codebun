import { useMemo, useRef, useState, useImperativeHandle, type Ref } from "react";

export function appendQuote(draft: string, text: string) {
  const quote = text.trim().replace(/^/gm, "> ");
  return `${draft ? draft + "\n\n" : ""}${quote}\n\n`;
}

export function useConversationDraft(conversationId: string, quoteMessage: Ref<(text: string) => void>) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const storageKey = `codebun.remote.draft.${conversationId}`;
  const restored = useMemo(() => {
    try {
      return sessionStorage.getItem(storageKey) ?? "";
    } catch {
      return "";
    }
  }, [storageKey]);
  const draft = drafts[conversationId] ?? restored;
  const setDraft = (text: string) => {
    setDrafts((current) => ({ ...current, [conversationId]: text }));
    try {
      if (text) sessionStorage.setItem(storageKey, text);
      else sessionStorage.removeItem(storageKey);
    } catch {}
  };
  const latest = useRef(new Map<string, string>());
  const editDraft = (text: string) => {
    latest.current.set(conversationId, text);
    setDraft(text);
  };
  const clearIfUnchanged = (sent: string) => {
    if ((latest.current.get(conversationId) ?? restored) === sent) editDraft("");
  };
  const field = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(quoteMessage, () => (text: string) => {
    editDraft(appendQuote(draft, text));
    if (field.current?.clientHeight) field.current.focus();
    else requestAnimationFrame(() => field.current?.focus());
  });
  return { draft, setDraft: editDraft, clearIfUnchanged, field };
}
