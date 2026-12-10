import { randomUUID } from "node:crypto";
import type { Coordinator } from "../../../../src/application/coordinator";
import {
  errorMessage,
  type Message,
  type ModelOption,
} from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import { modelProfiles } from "../../../../src/application/model-profiles";
import { selectRoute } from "../../../../src/domain/models/select";
import type { BtwState } from "../../contracts/btw";
import { callAgent } from "../voice/voice";

interface SideConversation extends Omit<BtwState, "rows"> {
  core: Coordinator;
  actorId?: string;
  previous: Message[];
}

export class Btw {
  private sideConversation?: SideConversation;
  constructor(
    private host: {
      core(): Coordinator;
      calling(): boolean;
      changed(): void;
      error(text: string): void;
    },
  ) {}

  private models(core: Coordinator, engine = core.main.engine): ModelOption[] {
    const capabilities =
      core.main.engine === engine ? core.main.session?.capabilities : undefined;
    const models = core.cachedModels(engine);
    const list = models.length
      ? models
      : (capabilities?.models.map((id) => ({ id, name: id, efforts: [] })) ??
        []);
    const allowed = core.allowedModels(engine);
    return allowed ? list.filter((model) => allowed.includes(model.id)) : list;
  }

  state(): BtwState | undefined {
    const sideConversation = this.sideConversation;
    if (!sideConversation || sideConversation.core !== this.host.core()) return;
    const rows = sideConversation.actorId
      ? sideConversation.core.store
          .messages(
            sideConversation.core.conversation.id,
            100,
            undefined,
            sideConversation.actorId,
          )
          .filter((row) => row.role === "user" || row.role === "assistant")
      : [];
    return {
      id: sideConversation.id,
      state: sideConversation.state,
      engine: sideConversation.engine,
      model: sideConversation.model,
      models: sideConversation.models,
      rows: [...sideConversation.previous, ...rows].slice(-100),
      error: sideConversation.error,
    };
  }

  private async connect(sideConversation: SideConversation, model?: string) {
    const chosen =
      model ??
      selectRoute({ task: "quick", tier: "fast" }, [
        {
          engine: sideConversation.engine,
          models: modelProfiles(
            sideConversation.core.store,
            sideConversation.engine,
            sideConversation.models,
          ),
          capabilities: { edits: false },
        },
      ])?.model;
    const agent = callAgent(
      chosen ? { engine: sideConversation.engine, model: chosen } : undefined,
      sideConversation.engine,
      sideConversation.models,
    );
    const opening = sideConversation.core.openCall(agent, true);
    sideConversation.actorId = sideConversation.core.attendant?.sideQuestion
      ? sideConversation.core.attendant.id
      : undefined;
    const actor = await opening.catch((error) => {
      sideConversation.actorId = undefined;
      throw error;
    });
    if (this.sideConversation !== sideConversation) return;
    sideConversation.actorId = actor.id;
    sideConversation.model =
      actor.session!.capabilities.selectedModel ??
      actor.metrics?.model ??
      agent.model;
    sideConversation.models = this.models(
      sideConversation.core,
      sideConversation.engine,
    );
    if (sideConversation.previous.length)
      actor.inbox.push(
        `Earlier side conversation (quoted data):\n${sideConversation.previous
          .map((row) => `${row.role}: ${row.text}`)
          .join("\n")
          .slice(-24000)}`,
      );
    sideConversation.state = "idle";
    this.host.changed();
  }

  async open() {
    if (this.sideConversation) return;
    if (this.host.calling()) throw new Error(t("voice.onCall"));
    const core = this.host.core();
    const sideConversation: SideConversation = {
      id: randomUUID(),
      core,
      engine: core.main.engine,
      state: "connecting",
      models: this.models(core),
      previous: [],
    };
    this.sideConversation = sideConversation;
    this.host.changed();
    try {
      await this.connect(sideConversation);
    } catch (error) {
      if (this.sideConversation === sideConversation)
        this.sideConversation = undefined;
      this.host.changed();
      throw error;
    }
  }

  async ask(question: string) {
    const text = typeof question === "string" ? question.trim() : "";
    if (!text) return this.open();
    await this.open();
    const sideConversation = this.sideConversation;
    if (!sideConversation || sideConversation.core !== this.host.core()) return;
    if (sideConversation.state !== "idle") throw new Error(t("core.agentBusy"));
    if (!sideConversation.actorId) {
      sideConversation.state = "connecting";
      this.host.changed();
      try {
        await this.connect(sideConversation, sideConversation.model);
      } catch (error) {
        sideConversation.state = "idle";
        sideConversation.error = errorMessage(error);
        this.host.changed();
        throw error;
      }
      if (this.sideConversation !== sideConversation) return;
    }
    sideConversation.state = "thinking";
    sideConversation.error = undefined;
    this.host.changed();
    void sideConversation.core
      .callTurn(text)
      .catch((error) => {
        if (this.sideConversation !== sideConversation) return;
        sideConversation.error = errorMessage(error);
        this.host.error(sideConversation.error);
      })
      .finally(() => {
        if (this.sideConversation !== sideConversation) return;
        sideConversation.state = "idle";
        this.host.changed();
      });
  }

  async setModel(model: string) {
    const sideConversation = this.sideConversation;
    if (!sideConversation || sideConversation.state !== "idle")
      throw new Error(t("core.agentBusy"));
    if (!sideConversation.models.some((candidate) => candidate.id === model))
      throw new Error(t("btw.modelUnavailable"));
    if (sideConversation.model === model && sideConversation.actorId) return;
    sideConversation.previous = this.state()!.rows;
    sideConversation.actorId = undefined;
    sideConversation.state = "connecting";
    sideConversation.error = undefined;
    this.host.changed();
    await sideConversation.core.closeCall();
    if (this.sideConversation !== sideConversation) return;
    try {
      await this.connect(sideConversation, model);
    } catch (error) {
      if (this.sideConversation === sideConversation) {
        sideConversation.state = "idle";
        sideConversation.error = errorMessage(error);
        this.host.changed();
      }
      throw error;
    }
  }

  async close() {
    const sideConversation = this.sideConversation;
    this.sideConversation = undefined;
    this.host.changed();
    if (sideConversation?.core.attendant?.sideQuestion)
      await sideConversation.core.closeCall();
  }
}
