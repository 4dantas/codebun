import type { Coordinator } from "../../application/coordinator";
import { newestModel } from "../../application/models";
import type { ModelOption } from "../../domain/types";
import { t } from "../../i18n/core";
import type { CommandInvocation, Modal } from "./commands";

const ultracodeChoice = "codebun:ultracode";
const supportsUltracode = (model?: ModelOption) =>
  !!model && (model.efforts.length > 0 || model.supportsThinking === true);
type LoadModelModal = (
  title: string,
  buildModal: (models: ModelOption[]) => Omit<Modal, "title">,
) => Promise<void>;

function buildModelLoader({ core, loadModal }: CommandInvocation): LoadModelModal {
  return (title, buildModal) =>
    loadModal(
      title,
      t("cmd.modelsLoading", { engine: core.conversation.engine }),
      async () => buildModal(await core.modelOptions()),
    );
}

export async function configureModel(invocation: CommandInvocation): Promise<void> {
  const { core, argumentText } = invocation;
  if (argumentText) {
    await core.configure({ model: argumentText });
    return;
  }
  await buildModelLoader(invocation)(
    t("cmd.modelTitle", { engine: core.conversation.engine }),
    (models) => modelPicker(invocation, models),
  );
}

function modelPicker(
  { core, runReportingErrors }: CommandInvocation,
  models: ModelOption[],
): Omit<Modal, "title"> {
  const isUltracodeEnabled = !!core.conversation.ultracode;
  return {
    text: models.length ? t("cmd.modelsAnnounced") : t("cmd.noModels"),
    selectedValue: core.selectedModel()?.id || core.conversation.model,
    choices: [
      ...models.map((model) => modelChoice(models, model)),
      {
        name: t(isUltracodeEnabled ? "cmd.ultracodeOn" : "cmd.ultracodeOff"),
        description: supportsUltracode(core.selectedModel())
          ? t("cmd.ultracodeSupported")
          : t("cmd.ultracodeUnsupported"),
        value: ultracodeChoice,
      },
    ],
    choose: (value) => {
      if (value === ultracodeChoice) {
        runReportingErrors(() => core.configure({ ultracode: !isUltracodeEnabled }));
        return;
      }
      if (value === core.selectedModel()?.id) return;
      runReportingErrors(() => core.configure({ model: value }));
    },
  };
}

function modelChoice(models: ModelOption[], model: ModelOption) {
  return {
    name: model.name,
    value: model.id,
    description: [
      newestModel(models, model.id)?.id === model.id ? t("cmd.modelNew") : undefined,
      model.description,
      model.id !== model.name ? model.id : undefined,
      model.isDefault ? t("cmd.nativeDefault") : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export async function configureEffort(invocation: CommandInvocation): Promise<void> {
  const { core, argumentText, runReportingErrors } = invocation;
  if (argumentText) {
    await core.configure({ effort: argumentText });
    return;
  }
  await buildModelLoader(invocation)(t("cmd.effortTitle"), (models) => {
    const model = selectedOrDefaultModel(core, models);
    const effectiveEffort = () =>
      core.main.session?.capabilities.effort ||
      core.conversation.effort ||
      model?.defaultEffort;
    return {
      selectedValue: effectiveEffort(),
      text: model?.efforts.length
        ? t("cmd.effortChoose", { model: model.name })
        : t("cmd.effortNone"),
      choices:
        model?.efforts.map((effort) => ({
          name: effort,
          value: effort,
          description:
            effort === model.defaultEffort
              ? t("cmd.nativeDefault")
              : t("cmd.effortAnnounced"),
        })) || [],
      choose: (effort) => {
        if (effort === effectiveEffort()) return;
        runReportingErrors(() => core.configure({ effort }));
      },
    };
  });
}

export async function configureUltracode(invocation: CommandInvocation): Promise<void> {
  const { core, argumentText, runReportingErrors } = invocation;
  if (argumentText) {
    if (!["on", "off"].includes(argumentText))
      throw new Error(t("cmd.ultracodeUsage"));
    await core.configure({ ultracode: argumentText === "on" });
    return;
  }
  await buildModelLoader(invocation)("Ultracode", (models) => {
    const model = selectedOrDefaultModel(core, models);
    const supported = supportsUltracode(model);
    return {
      selectedValue: core.conversation.ultracode ? "on" : "off",
      text: supported
        ? t("cmd.ultracodeText", { model: model!.name })
        : t("cmd.ultracodeTextUnavailable"),
      choices: [
        ...(supported
          ? [
              {
                name: t("cmd.enable"),
                value: "on",
                description: t("cmd.enableDescription"),
              },
            ]
          : []),
        {
          name: t("cmd.disable"),
          value: "off",
          description: t("cmd.disableDescription"),
        },
      ],
      choose: (value) => {
        const enabled = value === "on";
        if (enabled === !!core.conversation.ultracode) return;
        runReportingErrors(() => core.configure({ ultracode: enabled }));
      },
    };
  });
}

function selectedOrDefaultModel(core: Coordinator, models: ModelOption[]): ModelOption | undefined {
  return core.selectedModel() ||
    models.find((option) => option.id === core.conversation.model) ||
    models.find((option) => option.isDefault) ||
    models[0];
}
