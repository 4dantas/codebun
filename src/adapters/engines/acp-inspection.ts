import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEBUN_VERSION } from "../../domain/version";
import { buildModelCatalog } from "./acp-models";
import { RpcProcess } from "./rpc";

const inspectionTimeoutMs = 12_000;

export async function inspectAcpModels(command: string, args: string[], env?: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), "codebun-acp-"));
  try {
    const rpc = new RpcProcess(command, args, cwd, { ...process.env, ...env });
    try {
      return await inspectTemporarySession(rpc, cwd);
    } finally {
      await rpc.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function inspectTemporarySession(rpc: RpcProcess, cwd: string) {
  const init = await rpc.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "codebun", version: CODEBUN_VERSION },
    clientCapabilities: {},
  }, inspectionTimeoutMs);
  if (!init.agentCapabilities?.sessionCapabilities?.delete) return;
  const session = await rpc.request("session/new", { cwd, mcpServers: [] }, inspectionTimeoutMs);
  if (!session.sessionId) return;
  try {
    return buildModelCatalog(session.configOptions ?? [], session.models?.availableModels ?? [], session.models?.currentModelId);
  } finally {
    await rpc.request("session/delete", { sessionId: session.sessionId }, inspectionTimeoutMs);
  }
}
