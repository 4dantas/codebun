import type { RouteCandidate } from "../domain/models/select";
import type { Delegation, EngineId, Mode } from "../domain/types";

export interface OrchestrationSettings {
  maxActors: number;
  maxDepth: number;
  autoDelegate: boolean;
  autoEscalate: boolean;
  preferred: Delegation;
  outcomeSummary: () => string;
  routeCandidates: (preferred: Delegation) => RouteCandidate[];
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
      ? "Delegate automatically; do not wait for the user to ask. When a request has independent parts, needs exploration across many files, an independent review or test runs, spawn CodeBun subagents with spawn_agent (in parallel when independent), keep doing the work only you can do, then wait_agent and integrate their results. Answer trivial one-step requests yourself."
      : mode === "goal"
        ? "In Goal mode, carry out the objective yourself. Start CodeBun delegates or native subagents only if the user explicitly asks you to delegate for this objective."
        : "Delegate only when the user asks for it or when the task cannot reasonably be done alone.",
    `Up to ${settings.maxActors - 1} delegates can run at once besides you. When delegating, list the parts that do not depend on each other and spawn them together, keeping the critical path and the integration yourself. One delegate doing everything in sequence is rarely the fastest; a part smaller than its own brief is not worth delegating. When the user asks for more agents, re-plan what is left this way and say in one sentence what you split, or why it cannot be split.`,
    `spawn_agent: set task (quick, implement, review, frontend, docs, debug, architecture, long, research, image) to route by model profile; tier is optional: quick → fast, debug, architecture and image → strong, the rest → balanced. Choose by the work, not by how much it matters: fast for lookups, extraction, renames and other mechanical edits; balanced for ordinary features, tests, reviews and docs; strong only for hard, risky or cross-cutting work. Tier strong on any other task needs reason (why the cheaper tiers will not do) or retry_of with the ID of the failed task it redoes; without either, the tier is ignored and the task's default routing applies. quick and docs stay at balanced or below whenever a model there can do them. CodeBun checks each delivery (tests run after the last edit, the independent review)${settings.autoEscalate ? " and redoes a routed task that fails a cheap check once on the next tier; wait_agent follows it" : ""}. The cheapest suitable model wins within a tier ($ is list price in and out per million tokens). Effort follows the chosen model's tier (fast low, balanced medium, strong high); set effort only to override it. Explicit engine/model win; avoid lists engines to route around. Without task, delegation defaults stay unchanged.`,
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
  return `${engine}: ${[...families.values()].join("; ") || "no profiles"}${allowed ? `; only models: ${allowed.join(", ")}` : ""}${capacity ? `; capacity: ${capacity}` : ""}.`;
}
