import type { Snapshot } from "../../contracts/protocol";
import { useId, useLayoutEffect, type Ref, type RefObject } from "react";
import { maxRemoteTextLength } from "../../contracts/remote";
import { Description, TextArea } from "@heroui/react";
import { call, useSnapshot, useTranscript } from "../host/store";
import { useT } from "../i18n";
import {
  Button,
  EngineMark,
  Problem,
  Select,
  agentName,
} from "../design";
import {
  ArrowUp,
  Folder,
} from "../design/icons";
import type { RunAction } from "../host/exclusive-action";
import { formatCompactNumber } from "../../../../src/presentation/format";
import { readReplyMetrics } from "./reply-metrics";
import { useConversationDraft } from "./draft";
import { ModelPicker } from "./model-picker";
import { readModelSelection } from "./model-selection";
import { composerShortcut, firstQueuedRequest } from "./shortcuts";
import { LiveStatus } from "./live-status";
import "./composer.css";

const COUNTER_VISIBLE_RATIO = 0.8;

function ContextUsage() {
  const t = useT();
  const usage = useSnapshot((snapshot) => snapshot.usage?.[snapshot.principal.id]);
  const used = usage?.contextTokens;
  const capacity = usage?.contextWindow;
  if (used === undefined || used < 0 || !capacity || capacity < 0) return null;
  const percent = Math.min(100, Math.round(used * 100 / capacity));
  return <span className="remote-model remote-context">{t("remote.contextLeft", {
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
  const selection = readModelSelection(snapshot);
  const { target } = selection;
  return (
    <div className="remote-chips">
      {workspace.folders.length > 1 && (
        <Select
          label={t("orchestrator.detail.folder")}
          size="sm"
          value={workspace.activeRootId}
          className="remote-folder-setting"
          disabled={disabled}
          options={workspace.folders.map((folder) => ({
            value: folder.id,
            label: folder.name,
            icon: <Folder />,
            disabled: !folder.available,
          }))}
          onChange={(id) => void run(() => call("rootSelect", { id }))}
        />
      )}
      <Select
        label={t("remote.agent")}
        size="sm"
        value={target.engine}
        className="remote-agent-setting"
        placeholder={agentName(target.engine)}
        disabled={disabled}
        options={snapshot.availability.agents.map((engine) => ({
          value: engine,
          label: agentName(engine),
          icon: <EngineMark engine={engine} size={14} />,
        }))}
        onChange={(engine) => void run(() => call("configure", { engine }))}
      />
      <ModelPicker key={JSON.stringify([conversation.id, workspace.activeRootId, target.engine])}
        selection={selection} disabled={disabled} run={run} />
      <Select
        label={t("remote.mode")}
        className="remote-mode-setting"
        size="sm"
        value={target.mode === "code" ? "auto" : target.mode}
        disabled={disabled}
        options={[
          { value: "auto", label: "Auto" },
          { value: "plan", label: "Plan" },
          { value: "goal", label: "Goal" },
        ]}
        onChange={(mode) => void run(() => call("configure", { mode }))}
      />
    </div>
  );
}

function resizeField(element: HTMLTextAreaElement) {
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}

function useAutoGrowingField(field: RefObject<HTMLTextAreaElement | null>, text: string, shown: boolean) {
  useLayoutEffect(() => {
    if (field.current && shown) resizeField(field.current);
  }, [field, text, shown]);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element || !shown) return;
    let previousWidth = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === previousWidth) return;
      previousWidth = element.clientWidth;
      resizeField(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [field, shown]);
}

function useInterruptedReply(snapshot: Snapshot) {
  const { principal } = snapshot;
  const rows = useTranscript();
  const latest = rows.findLast((row) => row.actorId === principal.id &&
    (row.role === "user" || (row.role === "assistant" && row.sender?.id === principal.id)));
  return !principal.busy && (snapshot.sessionState === "failed" ||
    readReplyMetrics(latest?.sender)?.interrupted === true ||
    readReplyMetrics(latest?.sender)?.failed === true);
}

interface ComposerActions {
  snapshot: Snapshot;
  draft: string;
  disabled: boolean;
  busy: boolean;
  run: RunAction;
  submit: (steer: boolean) => Promise<void>;
}

function handleComposerKey(
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  { snapshot, draft, disabled, busy, run, submit }: ComposerActions,
) {
  if (event.key !== "Enter") return;
  const desktopKeyboard = matchMedia("(pointer: fine)").matches && !!event.currentTarget.closest("[data-desktop]");
  const shortcut = composerShortcut(event.nativeEvent, desktopKeyboard);
  if (!shortcut) return;
  event.preventDefault();
  if (shortcut === "prioritize" && !draft.trim()) {
    const queued = firstQueuedRequest(snapshot);
    if (queued && !disabled && !busy) void run(() => call("queueSendNow", queued));
    return;
  }
  void submit(shortcut === "prioritize");
}

export function Composer({
  isPhone,
  disabled,
  shown,
  busy,
  error,
  run,
  quoteMessage,
  onShowTasks,
}: {
  disabled: boolean;
  isPhone: boolean;
  shown: boolean;
  busy: boolean;
  error: string;
  quoteMessage: Ref<(text: string) => void>;
  onShowTasks: () => void;
  run: RunAction;
}) {
  const t = useT();
  const snapshot = useSnapshot();
  const { principal } = snapshot;
  const interrupted = useInterruptedReply(snapshot);
  const { draft, setDraft, clearIfUnchanged, field } = useConversationDraft(snapshot.conversation.id, quoteMessage);
  useAutoGrowingField(field, draft, shown);
  const limitId = useId();
  const isTooLong = draft.length > maxRemoteTextLength;
  const showsCounter =
    draft.length >= maxRemoteTextLength * COUNTER_VISIBLE_RATIO;
  const isReady = !disabled && !busy && !snapshot.welcome;
  const canSend = isReady && !isTooLong && !!draft.trim();
  const isRunning = principal.busy && principal.state === "running" && principal.startedAt !== undefined;
  const canSteer = isRunning &&
    /^(codex|claude)(@|$)/.test(principal.engine) && !draft.trimStart().startsWith("/");
  const submit = async (steer = false) => {
    if (!canSend) return;
    const sent = draft;
    const startedAt = principal.startedAt;
    const accepted = steer && canSteer && startedAt !== undefined
      ? await run(() => call("steer", { text: sent, startedAt }))
      : await run(() => call("submit", { text: sent }));
    if (accepted) clearIfUnchanged(sent);
  };
  const steer = canSteer && canSend && (
    <Button type="button" className="remote-steer" size="sm" onClick={() => void submit(true)}>
      {t("remote.steer")}
    </Button>
  );
  return (
    <form
      className="remote-composer"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <LiveStatus key={snapshot.conversation.id} disabled={disabled} busy={busy} run={run}
        onShowTasks={onShowTasks} steer={isPhone && steer} />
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
          onKeyDown={(event) => handleComposerKey(event, { snapshot, draft, disabled, busy, run, submit })}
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
        <ContextUsage />
        <div className="remote-field-row">
          <ConversationSettings disabled={disabled || busy || snapshot.welcome} run={run} />
          {!isPhone && steer}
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
