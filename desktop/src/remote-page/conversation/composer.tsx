import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { maxRemoteTextLength } from "../../contracts/remote";
import { Description, TextArea } from "@heroui/react";
import { call, useSnapshot, useTranscript } from "../host/store";
import { useT } from "../i18n";
import {
  Badge,
  Button,
  EngineMark,
  Problem,
  Select,
  Spinner,
  agentName,
} from "../design";
import {
  ArrowUp,
  Square,
  Orchestrator as OrchestratorIcon,
} from "../design/icons";
import { isWorking } from "../host/task-status";
import type { RunAction } from "../host/exclusive-action";
import { formatCompactNumber } from "../../../../src/presentation/format";
import { readReplyMetrics } from "./reply-metrics";
import { currentActivity } from "../../../../src/presentation/activity";

const COUNTER_VISIBLE_RATIO = 0.8;

function LiveStatus({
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
  const activeTasks = snapshot.tasks.filter((task) => isWorking(task.state));
  if (!snapshot.principal.busy && !activeTasks.length) return null;
  const { principal } = snapshot;
  const principalRows = rows.filter((row) => row.actorId === principal.id);
  const label = principal.busy
    ? currentActivity(principalRows, principal.state)
    : t("remote.subagents");
  return (
    <div className="remote-live" role="status">
      <Spinner />
      <span className="min-w-0 flex-1 truncate">
        {label}
      </span>
      {activeTasks.length > 0 && (
        <span
          role="img"
          aria-label={`${t("remote.subagents")}: ${activeTasks.length}`}
        >
          <Badge tone="accent">
            <OrchestratorIcon className="size-3" />
            {activeTasks.length}
          </Badge>
        </span>
      )}
      <Button
        size="sm"
        variant="danger"
        icon={<Square />}
        disabled={disabled || busy}
        onClick={() => void run(() => call("stopSessionWork"))}
      >
        {t("remote.stop")}
      </Button>
    </div>
  );
}

function ContextUsage() {
  const t = useT();
  const usage = useSnapshot((snapshot) => snapshot.usage?.[snapshot.principal.id]);
  const used = usage?.contextTokens;
  const capacity = usage?.contextWindow;
  if (used === undefined || used < 0 || !capacity || capacity < 0) return null;
  const percent = Math.min(100, Math.round(used * 100 / capacity));
  return <span className="remote-model">{t("remote.contextLeft", {
    percent,
    tokens: formatCompactNumber(Math.max(0, capacity - used)),
  })}</span>;
}

function ConversationSettings({
  disabled,
  run,
}: {
  disabled: boolean;
  run: RunAction;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const { conversation } = snapshot;
  const { workspace } = conversation;
  return (
    <div className="remote-chips">
      {workspace.folders.length > 1 && (
        <Select
          label={t("orchestrator.detail.folder")}
          size="sm"
          value={workspace.activeRootId}
          disabled={disabled}
          options={workspace.folders.map((folder) => ({
            value: folder.id,
            label: folder.name,
            disabled: !folder.available,
          }))}
          onChange={(id) => void run(() => call("rootSelect", { id }))}
        />
      )}
      <Select
        label={t("remote.agent")}
        size="sm"
        value={conversation.engine}
        disabled={disabled}
        options={snapshot.availability.agents.map((engine) => ({
          value: engine,
          label: agentName(engine),
          icon: <EngineMark engine={engine} size={14} />,
        }))}
        onChange={(engine) => void run(() => call("configure", { engine }))}
      />
      <Select
        label={t("remote.mode")}
        size="sm"
        value={conversation.mode === "code" ? "auto" : conversation.mode}
        disabled={disabled}
        options={[
          { value: "auto", label: "Auto" },
          { value: "plan", label: "Plan" },
          { value: "goal", label: "Goal" },
        ]}
        onChange={(mode) => void run(() => call("configure", { mode }))}
      />
      <ContextUsage />
      <span className="remote-model">
        {snapshot.model?.name ?? conversation.model ?? t("remote.model")}
      </span>
    </div>
  );
}

function useConversationDraft(conversationId: string) {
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
  return { draft, setDraft: editDraft, clearIfUnchanged };
}

function useAutoGrowingField(text: string, shown: boolean) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element || !shown) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text, shown]);
  return field;
}

export function Composer({
  disabled,
  shown,
  busy,
  error,
  run,
}: {
  disabled: boolean;
  shown: boolean;
  busy: boolean;
  error: string;
  run: RunAction;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const { principal, conversation: { id: conversationId } } = snapshot;
  const rows = useTranscript();
  const latest = rows.findLast((row) => row.actorId === principal.id &&
    (row.role === "user" || (row.role === "assistant" && row.sender?.id === principal.id)));
  const interrupted = !principal.busy && (snapshot.sessionState === "failed" ||
    readReplyMetrics(latest?.sender)?.interrupted === true);
  const { draft, setDraft, clearIfUnchanged } =
    useConversationDraft(conversationId);
  const field = useAutoGrowingField(draft, shown);
  const limitId = useId();
  const isTooLong = draft.length > maxRemoteTextLength;
  const showsCounter =
    draft.length >= maxRemoteTextLength * COUNTER_VISIBLE_RATIO;
  const canSend = !disabled && !busy && !isTooLong && !!draft.trim();
  const canSteer = principal.busy && principal.state === "running" && principal.startedAt !== undefined &&
    (principal.engine === "codex" || principal.engine === "claude") && !draft.trimStart().startsWith("/");
  const submit = async (steer = false) => {
    if (!canSend) return;
    const sent = draft;
    const startedAt = principal.startedAt;
    const accepted = steer && canSteer && startedAt !== undefined
      ? await run(() => call("steer", { text: sent, startedAt }))
      : await run(() => call("submit", { text: sent }));
    if (accepted) clearIfUnchanged(sent);
  };
  return (
    <form
      className="remote-composer"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <LiveStatus disabled={disabled} busy={busy} run={run} />
      <Problem text={error} />
      {interrupted && !draft && (
        <Button type="button" size="sm" disabled={disabled} onClick={() => {
          setDraft(t("remote.resumePrompt"));
          field.current?.focus();
        }}>{t("remote.resumeReply")}</Button>
      )}
      <div className="remote-field">
        <TextArea
          ref={field}
          aria-label={t("remote.prompt")}
          placeholder={t("remote.prompt")}
          rows={1}
          aria-invalid={isTooLong}
          aria-describedby={showsCounter ? limitId : undefined}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit(canSteer);
          }}
        />
        {showsCounter && (
          <Description id={limitId} className="px-2 text-right text-sm">
            {isTooLong && (
              <span role="alert" className="text-error">
                {t("remote.shorten", { limit: maxRemoteTextLength, count: draft.length - maxRemoteTextLength })}
              </span>
            )}
            {!isTooLong && <>{draft.length} / {maxRemoteTextLength}</>}
          </Description>
        )}
        <div className="remote-field-row">
          <ConversationSettings disabled={disabled} run={run} />
          {canSteer && canSend && (
            <Button type="button" size="sm" onClick={() => void submit(true)}>
              {t("remote.steer")}
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            aria-label={t(principal.busy ? "remote.enqueue" : "remote.send")}
            loading={busy}
            disabled={!canSend}
            className="remote-send"
          >
            {!busy && <ArrowUp />}
          </Button>
        </div>
      </div>
    </form>
  );
}
