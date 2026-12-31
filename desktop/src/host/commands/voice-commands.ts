import { t } from "../../../../src/i18n/core";
import type { DesktopSession } from "../ports/session-port";
import type { Handlers } from "../ports/host-ports";
import type { HostCommandsContext } from "../ports/host-command-context";
import { requireEngine } from "./host-command-validation";

export function voiceCommands<Session extends DesktopSession>(
  context: HostCommandsContext<Session>,
) {
  return {
    voiceInstall: (input) => input?.cancel ? context.voice.cancelInstall() : context.voice.install(),
    dictationStart: () => context.voice.dictationStart(),
    dictationStop: () => context.voice.dictationStop(),
    dictationCancel: () => context.voice.dictationCancel(),
    callStart: async (input) => {
      await context.swapQueue;
      if (context.btw.state()) throw new Error(t("btw.inProgress"));
      return context.voice.callStart(
        typeof input?.taskId === "string" ? input.taskId : undefined,
      );
    },
    callEnd: () => context.guarded("end call", () => context.voice.callEnd()),
    callInterrupt: () => context.voice.callInterrupt(),
    callMute: ({ muted }) => context.voice.callMute(muted === true),
    setCallAgent: ({ engine, model, effort }) => {
      if (engine) requireEngine(engine);
      context.voice.setAgent(
        engine && {
          engine,
          model: typeof model === "string" ? model : undefined,
          effort: typeof effort === "string" ? effort : undefined,
        },
      );
    },
    callModels: async ({ engine, refresh }) => {
      requireEngine(engine);
      const { core } = context;
      if (refresh === true) await context.refreshModels(core, engine, !core.cachedModels(engine).length);
      return context.voice.models(context.core, engine);
    },
    voiceSettings: (changes) => context.voice.settings(changes ?? undefined),
    voiceSample: ({ speaker }) =>
      context.voice.sample({ speaker }),
  } satisfies Partial<Handlers>;
}
