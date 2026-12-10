import { useLayoutEffect, useRef, useState } from "react";
import { TextArea } from "@heroui/react";
import { call, useSnapshot } from "../host/store";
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
  const activeTasks = snapshot.tasks.filter((task) => isWorking(task.state));
  if (!snapshot.principal.busy && !activeTasks.length) return null;
  return (
    <div className="remote-live" role="status">
      <Spinner />
      <span className="min-w-0 flex-1 truncate">
        {snapshot.activity[snapshot.principal.id]?.title ?? snapshot.notice}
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
      <span className="remote-model">
        {snapshot.model?.name ?? conversation.model ?? t("remote.model")}
      </span>
    </div>
  );
}

function useConversationDraft(conversationId: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[conversationId] ?? "";
  const setDraft = (text: string) =>
    setDrafts({ ...drafts, [conversationId]: text });
  const clearIfUnchanged = (sent: string) =>
    setDrafts((current) => ({
      ...current,
      [conversationId]:
        current[conversationId] === sent ? "" : (current[conversationId] ?? ""),
    }));
  return { draft, setDraft, clearIfUnchanged };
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
  const conversationId = useSnapshot((snapshot) => snapshot.conversation.id);
  const { draft, setDraft, clearIfUnchanged } =
    useConversationDraft(conversationId);
  const field = useAutoGrowingField(draft, shown);
  const submit = async () => {
    if (!draft.trim() || disabled) return;
    const sent = draft;
    if (await run(() => call("submit", { text: sent }))) clearIfUnchanged(sent);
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
      <div className="remote-field">
        <TextArea
          ref={field}
          aria-label={t("remote.prompt")}
          placeholder={t("remote.prompt")}
          rows={1}
          maxLength={16000}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="remote-field-row">
          <ConversationSettings disabled={disabled} run={run} />
          <Button
            type="submit"
            variant="primary"
            aria-label={t("remote.send")}
            loading={busy}
            disabled={disabled || !draft.trim()}
            className="remote-send"
          >
            {!busy && <ArrowUp />}
          </Button>
        </div>
      </div>
    </form>
  );
}
