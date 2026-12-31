import { CODEBUN_VERSION } from "../../domain/version";
import { t } from "../../i18n/core";
import { RpcProcess } from "./rpc";
import type { ModelOption } from "../../domain/types";

export const codexAppServerArgs = ["app-server", "--listen", "stdio://"];

export async function readModels(rpc: RpcProcess): Promise<ModelOption[]> {
  const rows: any[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.request(
      "model/list",
      { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) },
      15000,
    );
    rows.push(...(page.data || []));
    cursor = page.nextCursor || undefined;
    if (cursor && cursors.has(cursor)) throw new Error(t("codex.pagination"));
    if (cursor) cursors.add(cursor);
    if (cursors.size > 100) throw new Error(t("codex.tooManyPages"));
  } while (cursor);
  return rows
    .map((model) => ({
      id: model.model || model.id,
      name: model.displayName || model.model || model.id,
      description: model.description,
      efforts: (model.supportedReasoningEfforts || [])
        .map((supported: any) => supported.reasoningEffort)
        .filter((effort: unknown) => typeof effort === "string"),
      defaultEffort: model.defaultReasoningEffort,
      isDefault: model.isDefault,
    }))
    .filter((model) => typeof model.id === "string");
}

export interface AppServerClient {
  executable: string;
  cwd: string;
  clientName: string;
  environment?: NodeJS.ProcessEnv;
}

export async function withInitializedAppServer<T>(
  { executable, cwd, clientName, environment }: AppServerClient,
  use: (rpc: RpcProcess) => Promise<T>,
): Promise<T> {
  const rpc = new RpcProcess(executable, codexAppServerArgs, cwd, environment);
  try {
    await rpc.request(
      "initialize",
      { clientInfo: { name: clientName, version: CODEBUN_VERSION } },
      15000,
    );
    rpc.notify("initialized");
    return await use(rpc);
  } finally {
    await rpc.close().catch(() => {});
  }
}
