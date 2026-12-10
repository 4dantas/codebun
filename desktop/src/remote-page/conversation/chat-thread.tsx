import { useEffect, useRef, useState } from "react";
import { Card } from "@heroui/react";
import type { Message } from "../../contracts/protocol";
import { call, useSnapshot, useTranscript } from "../host/store";
import { useT } from "../i18n";
import {
  Badge,
  Button,
  ConversationArt,
  EmptyState,
  EngineMark,
  IconButton,
  StatusDot,
  agentName,
} from "../design";
import { ArrowDown, Play, X } from "../design/icons";
import { Rich } from "./rich";
import type { RunAction } from "../host/exclusive-action";
import { Goal } from "./goal";
import { PendingQuestion } from "./pending-question";

function parseToolStep(text: string): { title: string; target?: string } {
  try {
    const step = JSON.parse(text);
    if (step && typeof step.title === "string")
      return {
        title: step.title,
        target: typeof step.target === "string" ? step.target : undefined,
      };
  } catch {}
  return { title: text };
}

function ChatMessage({
  message,
  previous,
}: {
  message: Message;
  previous?: Message;
}) {
  const t = useT();
  if (message.role === "user")
    return (
      <div className="remote-bubble">
        {message.sender?.name && (
          <p className="remote-from">{message.sender.name}</p>
        )}
        <Rich text={message.text} />
      </div>
    );
  if (message.role === "system")
    return <p className="remote-system">{message.text}</p>;
  const continuesPreviousReply =
    previous?.role === "assistant" &&
    previous.engine === message.engine &&
    previous.sender?.name === message.sender?.name;
  return (
    <article className="remote-reply">
      {!continuesPreviousReply && (
        <p className="remote-from">
          {message.engine && <EngineMark engine={message.engine} size={14} />}
          {message.sender?.name ??
            (message.engine ? agentName(message.engine) : t("remote.agent"))}
        </p>
      )}
      <Rich text={message.text} />
    </article>
  );
}

function ActivityTrail({
  activities,
  busy,
}: {
  activities: Message[];
  busy: boolean;
}) {
  const t = useT();
  if (!activities.length) return null;
  return (
    <section className="remote-trail" aria-label={t("remote.activity")}>
      {activities.map((activity, index) => {
        const { title, target } = parseToolStep(activity.text);
        const isCurrent = busy && index === activities.length - 1;
        return (
          <p key={activity.id}>
            <StatusDot
              tone={isCurrent ? "accent" : "neutral"}
              pulse={isCurrent}
            />
            <span className="truncate">{title}</span>
            {target && <code className="truncate">{target}</code>}
          </p>
        );
      })}
    </section>
  );
}

function PromptQueue({
  disabled,
  busy,
  run,
}: {
  disabled: boolean;
  busy: boolean;
  run: RunAction;
}) {
  const t = useT();
  const queue = useSnapshot((snapshot) => snapshot.queue);
  const paused = useSnapshot((snapshot) => snapshot.queuePaused);
  if (!queue.length) return null;
  return (
    <Card>
      <Card.Header className="remote-head">
        <Card.Title className="flex-1">{t("remote.queue")}</Card.Title>
        <Badge>{queue.length}</Badge>
      </Card.Header>
      <Card.Content>
        {queue.map((queued) => (
          <div key={queued.id} className="remote-queued">
            <p className="remote-pre min-w-0 flex-1 text-md text-muted">
              {queued.text}
            </p>
            <IconButton
              size="sm"
              label={t("remote.queueRemove")}
              disabled={disabled || busy}
              onClick={() =>
                void run(() => call("queueRemove", { id: queued.id }))
              }
            >
              <X />
            </IconButton>
          </div>
        ))}
      </Card.Content>
      {paused && (
        <Card.Footer>
          <Button
            icon={<Play />}
            disabled={disabled}
            loading={busy}
            onClick={() => void run(() => call("queueResume"))}
          >
            {t("remote.queueResume")}
          </Button>
        </Card.Footer>
      )}
    </Card>
  );
}

function useFollowedThreadEnd(
  conversationId: string,
  rows: Message[],
  permissionCount: number,
) {
  const [atEnd, setAtEnd] = useState(true);
  const end = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const scrollToEnd = (behavior?: ScrollBehavior) =>
    end.current?.scrollIntoView({ block: "end", behavior });
  useEffect(() => {
    if (following.current) scrollToEnd();
  }, [rows, permissionCount]);
  useEffect(() => {
    following.current = true;
    setAtEnd(true);
    scrollToEnd();
  }, [conversationId]);
  const trackScroll = (thread: HTMLElement) => {
    following.current =
      thread.scrollHeight - thread.clientHeight - thread.scrollTop < 100;
    setAtEnd(following.current);
  };
  return { atEnd, end, trackScroll, scrollToEnd };
}

export function ChatThread({
  disabled,
  busy,
  run,
}: {
  disabled: boolean;
  busy: boolean;
  run: RunAction;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const rows = useTranscript();
  const { atEnd, end, trackScroll, scrollToEnd } = useFollowedThreadEnd(
    snapshot.conversation.id,
    rows,
    snapshot.permissions.length,
  );
  const messages = rows.filter(
    (row) =>
      row.role === "user" || row.role === "assistant" || row.role === "system",
  );
  const activities = rows.filter((row) => row.role === "activity").slice(-5);
  const isEmpty =
    !messages.length &&
    !activities.length &&
    !snapshot.goal &&
    !snapshot.permissions.length &&
    !snapshot.queue.length;
  return (
    <div className="remote-thread-frame">
      <div
        className="remote-thread"
        onScroll={(event) => trackScroll(event.currentTarget)}
      >
        {isEmpty && (
          <EmptyState
            className="remote-empty"
            illustration={<ConversationArt />}
            title={t("remote.empty")}
          />
        )}
        {messages.map((message, index) => (
          <ChatMessage
            key={message.id}
            message={message}
            previous={messages[index - 1]}
          />
        ))}
        <ActivityTrail activities={activities} busy={snapshot.principal.busy} />
        <Goal disabled={disabled} />
        {snapshot.permissions.map((permission) => (
          <PendingQuestion
            key={permission.id}
            permission={permission}
            disabled={disabled}
          />
        ))}
        <PromptQueue disabled={disabled} busy={busy} run={run} />
        <div ref={end} />
      </div>
      {!atEnd && (
        <IconButton
          label={t("chat.latest")}
          className="remote-jump"
          onClick={() => scrollToEnd("smooth")}
        >
          <ArrowDown />
        </IconButton>
      )}
    </div>
  );
}
