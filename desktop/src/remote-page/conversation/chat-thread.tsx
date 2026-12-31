import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Card } from "@heroui/react";
import { sameMessageAuthor } from "../../../../src/domain/agent-identity";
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
  agentName,
} from "../design";
import { ArrowDown, Play, X } from "../design/icons";
import { Rich } from "./rich";
import type { RunAction } from "../host/exclusive-action";
import { Goal } from "./goal";
import { PendingQuestion } from "./pending-question";
import { PendingPlan, pendingPlan } from "./pending-plan";
import { isWorking } from "../host/task-status";
import { ActivityGroup } from "./activity-group";
import { readReplyMetrics, ReplyMetricsFooter } from "./reply-metrics";
import { groupThreadRows } from "./activity-steps";
import { MessageActions } from "./message-actions";
import { ThreadSearch, useMessageShortcuts, type useThreadSearch } from "./thread-search";

const FAILURE_REVEAL_TOLERANCE = 2;
const FOLLOW_END_DISTANCE = 100;

const preferredScrollBehavior = (): ScrollBehavior =>
  matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

function revealNextFailure(thread: HTMLElement) {
  const failures = [
    ...thread.querySelectorAll<HTMLElement>(".remote-activity[data-failed]"),
  ];
  const threadTop = thread.getBoundingClientRect().top;
  const target =
    failures.find(
      (failure) =>
        failure.getBoundingClientRect().top - threadTop >
          (Number.parseFloat(getComputedStyle(failure).scrollMarginBlockStart) || 0) + FAILURE_REVEAL_TOLERANCE,
    ) ?? failures[0];
  if (!target) return;
  target.scrollIntoView({ block: "start", behavior: preferredScrollBehavior() });
  target
    .querySelector<HTMLElement>(".remote-activity-trigger")
    ?.focus({ preventScroll: true });
}

function ThreadNavigation({
  failedGroupCount,
  onNextFailure,
  onLatest,
}: {
  failedGroupCount: number;
  onNextFailure: () => void;
  onLatest: () => void;
}) {
  const t = useT();
  return (
    <nav className="remote-thread-nav" aria-label={t("remote.threadNavigation")}>
      {failedGroupCount > 0 && (
        <Button
          size="sm"
          variant="danger"
          className="remote-next-error"
          onClick={onNextFailure}
        >
          {t("remote.activity.nextError", { count: failedGroupCount })}
        </Button>
      )}
      <IconButton label={t("chat.latest")} className="remote-jump" onClick={onLatest}>
        <ArrowDown />
      </IconButton>
    </nav>
  );
}

const ChatMessage = memo(function ChatMessage({
  message,
  previous,
  onQuote,
}: {
  onQuote: (text: string) => void;
  message: Message;
  previous?: Message;
}) {
  const t = useT();
  if (message.role === "user")
    return (
      <div className="remote-bubble" data-message={message.id}>
        <div className="remote-prompt">
          {message.sender?.name && <p className="remote-from">{message.sender.name}</p>}
          <Rich text={message.text} />
        </div>
        <MessageActions message={message} onQuote={onQuote} />
      </div>
    );
  if (message.role === "system")
    return <p className="remote-system" data-message={message.id}>{message.text}</p>;
  const replyMetrics = readReplyMetrics(message.sender);
  const engine = message.sender?.engine ?? message.engine;
  const continuesPreviousReply = previous?.role === "assistant" && sameMessageAuthor(previous, message);
  return (
    <article className="remote-reply" data-message={message.id}>
      {!continuesPreviousReply && (
        <p className="remote-from">
          {engine && <EngineMark engine={engine} size={14} />}
          <span className="truncate">{message.sender?.name ?? (engine ? agentName(engine) : t("remote.agent"))}</span>
        </p>
      )}
      <Rich text={message.text} />
      <div className="remote-reply-footer">
        <MessageActions message={message} onQuote={onQuote} />
        {replyMetrics && (
          <ReplyMetricsFooter metrics={replyMetrics} model={message.sender?.model} />
        )}
      </div>
    </article>
  );
});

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
  const principal = useSnapshot((snapshot) => snapshot.principal);
  const startedAt = principal.busy && principal.state === "running" ? principal.startedAt : undefined;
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
              {queued.draft?.trim() || queued.text}
            </p>
            {startedAt !== undefined && (
              <Button size="sm" variant="danger" disabled={disabled || busy}
                onClick={() => void run(() => call("queueSendNow", { id: queued.id, startedAt }))}>
                {t("remote.interruptAndSend")}
              </Button>
            )}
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
  shown: boolean,
) {
  const [atEnd, setAtEnd] = useState(true);
  const end = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const viewport = useRef({ width: 0, height: 0 });
  const scrollToEnd = (behavior?: ScrollBehavior) =>
    end.current?.scrollIntoView({ block: "end", behavior });
  useLayoutEffect(() => {
    following.current = true;
    setAtEnd(true);
  }, [conversationId]);
  useLayoutEffect(() => {
    if (!shown) return;
    const thread = end.current?.parentElement;
    if (!thread) return;
    const follow = () => {
      viewport.current = { width: thread.clientWidth, height: thread.clientHeight };
      if (following.current) thread.scrollTop = thread.scrollHeight;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(thread);
    return () => observer.disconnect();
  }, [conversationId, rows, permissionCount, shown]);
  const trackScroll = (thread: HTMLElement) => {
    const { clientHeight, clientWidth, scrollHeight, scrollTop } = thread;
    if (!clientHeight) return;
    const isResizing = viewport.current.height !== clientHeight || viewport.current.width !== clientWidth;
    if (shown && following.current && isResizing) return;
    following.current = scrollHeight - clientHeight - scrollTop < FOLLOW_END_DISTANCE;
    setAtEnd(following.current);
  };
  return { atEnd, end, trackScroll, scrollToEnd };
}

export function ChatThread({
  search,
  onQuote,
  shown,
  disabled,
  busy,
  run,
}: {
  disabled: boolean;
  busy: boolean;
  run: RunAction;
  shown: boolean;
  search: ReturnType<typeof useThreadSearch>;
  onQuote: (text: string) => void;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const rows = useTranscript();
  const plan = pendingPlan(snapshot);
  const { atEnd, end, trackScroll, scrollToEnd } = useFollowedThreadEnd(
    snapshot.conversation.id,
    rows,
    snapshot.permissions.length + (plan ? 1 : 0),
    shown && !search.isOpen,
  );
  useMessageShortcuts(end, shown);
  const items = useMemo(() => {
    const active = new Set(snapshot.tasks.filter((task) => isWorking(task.state)).map((task) => task.id));
    if (snapshot.principal.busy) active.add(snapshot.principal.id);
    return groupThreadRows(rows, active);
  }, [rows, snapshot.principal.busy, snapshot.principal.id, snapshot.tasks, snapshot.locale]);
  const failedGroupCount = items.filter(
    (item) =>
      item.kind === "activity" && item.steps.some((step) => step.state === "failed"),
  ).length;
  const hasPendingWork = snapshot.permissions.length > 0 || !!plan || snapshot.queue.length > 0;
  const isEmpty = !items.length && !snapshot.goal && !hasPendingWork;
  return (
    <div className="remote-thread-frame">
      {search.isOpen && <ThreadSearch search={search} items={items} end={end} />}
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
        {items.map((item) =>
          item.kind === "message" ? (
            <ChatMessage
              key={item.message.id}
              message={item.message}
              previous={item.previous}
              onQuote={onQuote}
            />
          ) : (
            <ActivityGroup key={item.id} steps={item.steps} />
          ),
        )}
        <Goal disabled={disabled} />
        {plan && <PendingPlan key={plan.id} proposal={plan} disabled={disabled} />}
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
      {!atEnd && !search.isOpen && (
        <ThreadNavigation
          failedGroupCount={failedGroupCount}
          onNextFailure={() => {
            const thread = end.current?.parentElement;
            if (thread) revealNextFailure(thread);
          }}
          onLatest={() => scrollToEnd(preferredScrollBehavior())}
        />
      )}
    </div>
  );
}
