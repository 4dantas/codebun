import { newestModel } from "../../../../src/application/models";
import { isEngine, type EngineId, type ModelOption } from "../../../../src/domain/types";
import type { Store } from "../../../../src/adapters/storage/store";
import type { Preferences } from "../../../../src/ports/persistence";
import type { VoiceState } from "../../contracts/protocol";

export type Agent = NonNullable<VoiceState["callAgent"]>;

const callAgentKey = "desktop:callAgent";

const agentReplacedByCallKey = (conversationId: string) =>
  `desktop:callReplaced:${conversationId}`;

export function forgetCallAgent(store: Preferences, engine: EngineId): void {
  const savedAgent = JSON.parse(store.preference(callAgentKey) || "null");
  if (savedAgent?.engine === engine) store.deletePreference(callAgentKey);
}

export function readCallAgent(store: () => Preferences): VoiceState["callAgent"] {
  try {
    const savedAgent = JSON.parse(store().preference(callAgentKey) || "null");
    if (savedAgent && isEngine(savedAgent.engine))
      return {
        engine: savedAgent.engine,
        model: savedAgent.model || undefined,
        effort:
          typeof savedAgent.effort === "string" && savedAgent.effort
            ? savedAgent.effort
            : undefined,
      };
  } catch {}
  return undefined;
}

export function saveCallAgent(store: Preferences, agent: VoiceState["callAgent"]) {
  store.setPreference(callAgentKey, JSON.stringify(agent ?? null));
}

export function restoreAgentReplacedByCall(store: Store, conversationId: string) {
  const key = agentReplacedByCallKey(conversationId);
  const savedAgentSettings = store.preference(key);
  if (!savedAgentSettings) return;
  store.setPreference(key, "");
  const conversation = store.conversation(conversationId);
  const { engine, model, effort, ultracode } = JSON.parse(savedAgentSettings);
  if (conversation && isEngine(engine))
    store.saveConversation({
      ...conversation,
      engine,
      model,
      effort,
      ultracode,
    });
}

const efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const effortRank = (effort: string) => (efforts.indexOf(effort) + 99) % 99;
const lightestEffort = (model?: ModelOption) =>
  model?.efforts.toSorted(
    (first, second) => effortRank(first) - effortRank(second),
  )[0];

function chooseCallModel(savedModel: string | undefined, models: ModelOption[]) {
  const fastModel = savedModel
    ? undefined
    : models.find((model) =>
        /haiku|mini|flash|fast/i.test(`${model.id} ${model.name}`),
      );
  return savedModel || newestModel(models, fastModel?.id)?.id || fastModel?.id;
}

function chooseCallEffort(savedEffort: string | undefined, model?: ModelOption) {
  const isSupported =
    savedEffort && (!model?.efforts.length || model.efforts.includes(savedEffort));
  return isSupported ? savedEffort : lightestEffort(model);
}

export function callAgent(
  savedAgent: Agent | undefined,
  engine: EngineId,
  models: ModelOption[],
): Agent {
  const modelId = chooseCallModel(savedAgent?.model, models);
  const model = models.find((candidate) =>
    modelId ? candidate.id === modelId : candidate.isDefault,
  );
  const effort = chooseCallEffort(savedAgent?.effort, model);
  return { engine: savedAgent?.engine ?? engine, model: modelId, effort };
}
