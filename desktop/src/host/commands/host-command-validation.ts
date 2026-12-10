import { isEngine } from "../../../../src/domain/types";
import { t } from "../../../../src/i18n/core";

export const requireEngine = (engine: string) => {
  if (!isEngine(engine)) throw new Error(t("cmd.chooseEngine"));
};

export const isExternalUrl = (url: unknown): url is string =>
  typeof url === "string" && /^https?:\/\//i.test(url);
