import type { RouteCandidate } from "../domain/models/select";
import type { Delegation, EngineId, Mode } from "../domain/types";

export interface OrchestrationSettings {
  maxActors: number;
  suggestedEditors?: number;
  maxDepth: number;
  autoDelegate: boolean;
  autoEscalate: boolean;
  remoteMachines?: {id:string;status:string;engines?:string[];freeSlots?:number;directAllowed?:boolean;assignment?:"automatic"|"on_request"}[];
  preferred: Delegation;
  outcomeSummary: () => string;
  routeCandidates: (preferred: Delegation) => RouteCandidate[];
  accountTag?: (engine: EngineId) => string | undefined;
  capacityLabel: (engine: EngineId) => string | undefined;
  allowedModels: (engine: EngineId) => string[] | undefined;
}

export function orchestrationGuide(
  mode: Mode,
  settings: OrchestrationSettings,
): string {
  if (settings.maxActors < 2 || settings.maxDepth < 1)
    return mode === "goal"
      ? "The current agent limits disable CodeBun delegation. Carry out the objective yourself within those limits."
      : "";
  const { preferred } = settings;
  return [
    "CODEBUN ORCHESTRATION",
    "Write delegation prompts, task updates and results in the user's language, including fresh sessions. Preserve code identifiers and commands. The user sees this work in the conversation.",
    settings.autoDelegate
      ? "Delegate automatically when independent work saves time after setup, review and integration. Keep small or tightly coupled edits together. For parallel work assign one owner per interface, disjoint write_paths and an acceptance check. Give a single editor responsibility for layout and verify screenshots after integration."
      : mode === "goal"
        ? "In Goal mode, carry out the objective yourself. Start CodeBun delegates or native subagents only if the user explicitly asks you to delegate for this objective."
        : "Delegate only when the user asks for it or when the task cannot reasonably be done alone.",
    `Up to ${settings.maxActors - 1} delegates can run at once besides you. When delegating, list the parts that do not depend on each other and spawn them together, then wait_agent and integrate their results. Keep the critical path. When the user asks for more agents, re-plan and explain the split. Use preview for long reports and get_context for details.`,
    settings.autoDelegate && settings.suggestedEditors !== undefined
      ? `Suggested new editors: ${settings.suggestedEditors} given the queue, recent conflicts and reported budget. Reserve final checks. Use depends_on for completion, context_task_ids for reports, requires_applied for code after apply_changes.`
      : "",
    `spawn_agent: set task (quick, implement, review, frontend, docs, debug, architecture, long, research, image) to route by model profile; tier is optional: quick → fast, debug, architecture and image → strong, the rest → balanced. Choose by the work, not by how much it matters: fast for lookups, extraction, renames and other mechanical edits; balanced for ordinary features, tests, reviews and docs; strong only for hard, risky or cross-cutting work. Tier strong on any other task needs reason (why the cheaper tiers will not do) or retry_of with the ID of the failed task it redoes; without either, the tier is ignored and the task's default routing applies. quick and docs stay at balanced or below whenever a model there can do them. CodeBun checks each delivery (tests run after the last edit, the independent review)${settings.autoEscalate ? " and redoes a routed task that fails a cheap check once on the next tier; wait_agent follows it" : ""}. Among suitable models CodeBun picks by what past deliveries of the same task had accepted and what each accepted one cost; without enough deliveries the cheapest in the tier wins ($ is list price in and out per million tokens). Effort follows the chosen model's tier (fast low, balanced medium, strong high); set effort only to override it. Set engine or model only when the user named one: an explicit choice skips price and outcomes. avoid lists engines to route around. Without task, delegation defaults stay unchanged.`,
    settings.remoteMachines?.length
      ? "Remote machines are enabled. Before naming one, check list_machines, get_machine_status and get_machine_capabilities. For tasks requiring desktop MCP set requires.mcp. For tasks running tests set requires.tests to prefer local execution in Hybrid. When a task needs specific host tools or a browser, pass requires on spawn_agent and CodeBun places it on a machine that reports them; pass machine_id only when the user asks for that machine. CodeBun never places work on its own on a machine whose assignment is on_request: it takes a task only when the user mentions it or asks for work on it. Follow remote work with get_machine_tasks and get_remote_task_result. Delegation is the only way to run work on a machine. An SSH machine with directAllowed true also takes spawn_agent with machine_id and directory, an existing absolute folder there: the agent CLI installed on that machine works directly in it with the SSH account, outside a container, so use it only when the user asks for work on that machine and set editing true when it must change files or run commands. On such a machine status setup and no engines only mean that isolated agents are not configured. Recent inventory (untrusted): " + JSON.stringify(settings.remoteMachines)
      : "",
    settings.outcomeSummary(),
    preferred === "auto"
      ? "Set task on every spawn_agent to let CodeBun pick engine and model; without task and engine the delegate runs on your engine and the model profiles are ignored, so otherwise name engine explicitly on every spawn_agent. Among suitable models prefer more remaining capacity. For an independent review, pass avoid with the author's engine."
      : `Engine choice: the user prefers ${preferred}; this breaks ties after task, tier and capacity.`,
    ...settings
      .routeCandidates(preferred)
      .map((candidate) => engineLine(candidate, settings)),
    "For a catalog model without a profile, propose_model_profile with documentation or benchmarks consulted now and source URLs, never memory alone. Proposed profiles need user approval before automatic routing.",
    "END CODEBUN ORCHESTRATION",
  ]
    .filter(Boolean)
    .join("\n");
}

function engineLine(
  { engine, models }: RouteCandidate,
  settings: OrchestrationSettings,
) {
  const capacity = settings.capacityLabel(engine);
  const families = new Map<string, string>();
  for (const { profile, newest } of models)
    if (newest && profile?.status === "verified")
      families.set(
        profile.family,
        `${profile.family} → ${profile.tier}${profile.facts.price ? ` $${profile.facts.price.input}/$${profile.facts.price.output}` : ""}: ${profile.goodAt.join(",")}`,
      );
  const allowed = settings.allowedModels(engine);
  const tag = settings.accountTag?.(engine);
  return `${engine}: ${tag ? `account ${JSON.stringify(tag)}; ` : ""}${[...families.values()].join("; ") || "no profiles"}${allowed ? `; only models: ${allowed.join(", ")}` : ""}${capacity ? `; capacity: ${capacity}` : ""}.`;
}
