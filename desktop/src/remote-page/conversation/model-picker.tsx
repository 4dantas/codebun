import { useState } from "react";
import { Input, Modal } from "@heroui/react";
import type { CommandInput } from "../../contracts/protocol";
import { Button, IconButton, Select } from "../design";
import { Check, ChevronsUpDown, X } from "../design/icons";
import { formatEffort } from "../design/effort";
import { searchText } from "../design/search";
import { useT } from "../i18n";
import { call } from "../host/store";
import type { RunAction } from "../host/exclusive-action";
import type { ModelSelection } from "./model-selection";

type ModelControls = {
  selection: ModelSelection;
  disabled: boolean;
  onConfigure: (settings: CommandInput<"configure">) => void;
};

function ThinkingControls({ selection, disabled, onConfigure }: ModelControls) {
  const t = useT();
  const { effort, efforts, supportsThinking, target } = selection;
  if (!supportsThinking) return null;
  return (
    <div className="remote-thinking">
      {efforts.length > 1 && (
        <div className="remote-effort">
          {t("remote.effort")}
          <Select label={t("remote.effort")} size="sm" disabled={disabled || target.ultracode}
            value={target.ultracode ? efforts.at(-1) : effort}
            options={efforts.map((level) => ({ value: level, label: formatEffort(level, t) }))}
            onChange={(level) => onConfigure({ effort: level })} />
        </div>
      )}
      <Button type="button" size="sm" variant={target.ultracode ? "primary" : "secondary"}
        disabled={disabled} aria-pressed={!!target.ultracode}
        onClick={() => onConfigure({ ultracode: !target.ultracode })}>
        {t("remote.ultracode")}
      </Button>
    </div>
  );
}

function ModelOptions({ selection, disabled, onConfigure }: ModelControls) {
  const t = useT();
  const [query, setQuery] = useState("");
  const needle = searchText(query);
  const matches = selection.models.filter((model) =>
    [model.name, model.id, model.description].some((field) => searchText(field ?? "").includes(needle)));
  if (!selection.models.length) return null;
  return (
    <>
      <Input type="search" value={query} aria-label={t("remote.findModel")} placeholder={t("remote.findModel")}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || disabled || !matches.length) return;
          event.preventDefault();
          onConfigure({ model: matches[0]!.id });
        }} />
      <div className="remote-model-list">
        {!matches.length && <p role="status">{t("rich.noMatches")}</p>}
        {matches.map((model) => (
          <button key={model.id} type="button" disabled={disabled} aria-pressed={model.id === selection.modelId}
            onClick={() => onConfigure({ model: model.id })}>
            <span>
              {model.name}
              {model.description && <small>{model.description}</small>}
            </span>
            {model.id === selection.modelId && <Check className="shrink-0" />}
          </button>
        ))}
      </div>
    </>
  );
}

export function ModelPicker({ selection, disabled, run }: {
  selection: ModelSelection;
  disabled: boolean;
  run: RunAction;
}) {
  const t = useT();
  const [isOpen, setOpen] = useState(false);
  const { modelName, target, effort, supportsThinking, models } = selection;
  const level = target.ultracode ? t("remote.ultracode") : effort && formatEffort(effort, t);
  const caption = [modelName || t("remote.model"), level].filter(Boolean).join(" · ");
  const onConfigure = (settings: CommandInput<"configure">) => {
    if (disabled) return;
    setOpen(false);
    if (settings.model && settings.model === selection.modelId) return;
    void run(() => call("configure", settings));
  };
  if (!models.length && !supportsThinking) return <span className="remote-model remote-model-setting">{caption}</span>;
  const controls = { selection, disabled, onConfigure };
  return (
    <>
      <Button type="button" className="remote-model-setting" aria-haspopup="dialog" aria-label={`${t("remote.model")}: ${caption}`}
        size="sm" disabled={disabled} onClick={() => setOpen(true)}>
        <span className="truncate">{caption}</span><ChevronsUpDown className="shrink-0 text-subtle" />
      </Button>
      <Modal.Backdrop isOpen={isOpen} onOpenChange={setOpen}>
        <Modal.Container placement="center">
          <Modal.Dialog className="remote-dialog remote-model-dialog">
            <Modal.Header className="remote-head">
              <Modal.Heading className="flex-1 text-lg font-medium">{t("remote.model")}</Modal.Heading>
              <IconButton label={t("remote.close")} onClick={() => setOpen(false)}><X /></IconButton>
            </Modal.Header>
            <Modal.Body className="flex flex-col gap-3">
              <ModelOptions {...controls} />
              <ThinkingControls {...controls} />
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </>
  );
}
