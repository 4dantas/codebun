import { dirname, join } from "node:path";
import { Rtk } from "../adapters/rtk";
import { Lightpanda } from "../adapters/browser/lightpanda";
import { Codegraph } from "../adapters/codegraph";
import { readAgentAccounts } from "../application/agent-accounts";
import { agentManifest } from "../adapters/engines/manifest";
import { memoryContext } from "../adapters/memory/context";
import { memoryProposal } from "../adapters/memory/proposal";
import { activeManagedMcps, activeManagedSkills } from "../adapters/mcp/registry";
import { inheritedInstructions } from "../adapters/workspace/context";
import { loadMcpSources } from "../adapters/workspace/mcp";
import { readReviewGuide } from "../adapters/workspace/review-guide";
import { Coordinator } from "../application/coordinator";
import type {
  Conversation,
  EngineAdapter,
  EngineId,
  Workspace,
} from "../domain/types";
import { gitChangeIntegration } from "../adapters/workspace/changes";
import type { Store } from "../adapters/storage/store";
import type { SessionTools } from "../ports/session-tools";

interface CoordinatorOptions {
  resumeId?: string;
  maxActors?: number;
  maxDepth?: number;
  initialConversation?: Pick<Conversation, "engine" | "mode" | "model" | "effort" | "ultracode">;
  sessionTools?: SessionTools;
}

export type LocalCoordinator = Coordinator<Store>;

export function createCoordinator(
  store: Store,
  workspace: Workspace,
  adapters: Record<EngineId, EngineAdapter>,
  {
    resumeId, maxActors, maxDepth, initialConversation,
    sessionTools = [new Rtk(store), new Lightpanda(store), new Codegraph(store)],
  }: CoordinatorOptions = {},
): LocalCoordinator {
  return new Coordinator(
    store,
    workspace,
    adapters,
    {
      engineProfile: (engine) => {
        const manifest = agentManifest(engine);
        const tag = readAgentAccounts(store).find(account => account.id === engine)?.tag;
        return tag ? { ...manifest, name: `${manifest.name} · ${tag}` } : manifest;
      },
      sessionReaders: { activeManagedMcps, activeManagedSkills, inheritedInstructions, loadMcpSources, memoryContext },
      readReviewGuide,
      proposeMemory: memoryProposal,
      changes: gitChangeIntegration(
        join(dirname(store.path), "worktrees"),
        store, store,
      ),
      sessionTools,
      resumeId,
      maxActors,
      maxDepth,
      initialConversation,
    },
  );
}
