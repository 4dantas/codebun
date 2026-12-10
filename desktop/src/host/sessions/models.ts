import type { Store } from "../../../../src/adapters/storage/store";
import { modelsKey } from "../../../../src/application/models";
import { isEngine, type ModelOption } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";
import {
  approveModelProfile,
  modelProfiles,
  rejectModelProfile,
} from "../../../../src/application/model-profiles";
import type { Commands } from "../../contracts/protocol";

export function modelProfileHandlers(
  store: () => Store,
): Pick<
  Commands,
  "modelProfiles" | "modelProfileApprove" | "modelProfileReject"
> {
  return {
    modelProfiles: ({ engine }) => {
      if (!isEngine(engine)) throw new Error(t("control.invalidAgent"));
      const current = store();
      let models: ModelOption[] = [];
      try {
        const saved: unknown = JSON.parse(
          current.preference(modelsKey(engine)) || "[]",
        );
        if (Array.isArray(saved))
          models = saved.filter(
            (model) =>
              model &&
              typeof model.id === "string" &&
              typeof model.name === "string" &&
              Array.isArray(model.efforts),
          );
      } catch {
      }
      return modelProfiles(current, engine, models);
    },
    modelProfileApprove: ({ family }) => approveModelProfile(store(), family),
    modelProfileReject: ({ family }) => rejectModelProfile(store(), family),
  };
}
