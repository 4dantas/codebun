import { useRef, useState } from "react";
import { formatDateTime } from "../../../../src/presentation/format";
import type { Message } from "../../contracts/protocol";
import { i18n, useT } from "../i18n";
import { IconButton } from "../design";
import { Check, Copy, Undo2 } from "../design/icons";
import { copyText } from "./clipboard";

function selectedMessageText(container: HTMLElement) {
  const selection = window.getSelection();
  const content = container.closest("[data-message]")?.querySelector(".remote-rich");
  if (!selection || !content?.contains(selection.anchorNode) || !content.contains(selection.focusNode)) return;
  return selection.toString().trim() || undefined;
}

export function MessageActions({ message, onQuote }: {
  message: Message;
  onQuote: (text: string) => void;
}) {
  const t = useT();
  const selection = useRef<string | undefined>(undefined);
  const actionText = (button: HTMLButtonElement) => {
    const text = selection.current ?? selectedMessageText(button) ?? message.text;
    selection.current = undefined;
    return text;
  };
  const [feedback, setFeedback] = useState<{ text: string; copied: boolean }>();
  const copied = feedback?.text === message.text ? feedback.copied : undefined;
  const time = formatDateTime(message.recordedAt, i18n.locale, { timeStyle: "short" });
  return (
    <div className="remote-message-actions"
      onPointerDownCapture={(event) => { selection.current = selectedMessageText(event.currentTarget); }}
      onPointerCancel={() => { selection.current = undefined; }}
      onKeyDown={() => { selection.current = undefined; }}>
      {time && <time dateTime={message.recordedAt} title={formatDateTime(message.recordedAt, i18n.locale)}>{time}</time>}
      <span role="status" className={copied === false ? "text-error" : "sr-only"}>
        {copied !== undefined && t(copied ? "remote.copied" : "remote.copyFailed")}
      </span>
      <IconButton size="sm" label={t("remote.copyMessage")}
        onClick={async (event) => {
          const text = actionText(event.currentTarget);
          setFeedback({ text: message.text, copied: await copyText(text) });
        }}>
        {copied ? <Check /> : <Copy />}
      </IconButton>
      <IconButton size="sm" label={t("remote.quoteMessage")}
        onClick={(event) => onQuote(actionText(event.currentTarget))}>
        <Undo2 />
      </IconButton>
    </div>
  );
}
