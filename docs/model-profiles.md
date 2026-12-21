# Model profiles

CodeBun uses a profile for each **model family** to route delegated tasks when the principal leaves the engine and model unspecified. [The catalog](../src/domain/models/catalog.ts) records each family's tier, strengths, verified version, facts, notes and dated sources. [Profile types](../src/domain/models/types.ts) describe the fields. [Family matching](../src/domain/models/family.ts) strips version, date and size tokens from model IDs. Internal reviewers and routers such as Cursor's `auto` are outside the delegation catalog.

## Evidence

Use the vendor's official documentation for facts such as vision support, context size and advertised uses. Leave an uncertain field absent. A missing field means unknown.

Use public benchmarks to compare families.

| Source | What it measures |
| --- | --- |
| Terminal-Bench (tbench.ai and Vals AI) | Agent tasks in a terminal, close to the work of a coding agent |
| SWE-bench Verified/Pro and DeepSWE | Fixing real repository issues, relevant to `implement` and `debug` |
| WebDev Arena (arena.ai) | Human preferences for generated interfaces, relevant to `frontend` |
| Artificial Analysis Intelligence Index | An independent aggregate score to break tier ties |
| Aider polyglot | Coding performance, only when the vendor publishes the score |

## Profile fields

- **`tier`** expresses relative capability. `strong` covers frontier models, `balanced` trades some capability for cost or speed, and `fast` favors low cost or latency. Reassess older families as the frontier moves.
- **`goodAt`** lists tasks supported by a benchmark or explicit vendor claim. An omitted task lacks evidence. The catalog has no supported `architecture` specialization. Image generation is an engine capability in [the manifest](../src/adapters/engines/manifest.ts). Only add `image` to a model profile with evidence that the model generates images.
- **`engines`** restricts the family to specific routes only when a source documents that restriction.
- **`checkedVersion`** names the newest catalog version verified for that family.
- **`facts.price`** records the vendor's list price for that version in US dollars per million uncached input and output tokens. Use the standard context band and state that choice in `note`. Use aggregators such as OpenRouter and Artificial Analysis only for cross-checks. Omit prices without a vendor listing, including Codex reserve quota and third-party-only prices for `gpt-oss`.

### Subscriptions

For a subscription, the router uses API prices as a rough proxy for relative quota consumption. Plans can weight models differently, the conversion may be unpublished, and higher effort can generate more output tokens. The comparison cannot predict a bill.

## Routing and outcomes

[Selection](../src/domain/models/select.ts) and [outcomes](../src/domain/models/outcomes.ts) refine the profile's starting point. [ACP Registry agents](extending.md#agents-from-the-acp-registry) have no routing profiles. To delegate to one, supply `engine: "acp:<id>"` to `spawn_agent`.

1. **Choose a tier.** By default, `quick` uses fast, `debug`, `architecture` and `image` use strong, and the rest use balanced. For `quick` and `docs`, the router caps a higher request at balanced when any eligible model at or below that tier exists. The route records `capped`. Requesting strong above a task's default requires `reason` or `retry_of`. Without either, the router uses the task default. Explicit model selection and automatic escalation are independent of this rule.
2. **Rank candidates.** Prefer the nearest tier, then the higher tier at equal distance. Within a tier, compare price, remaining quota and preferred engine in that order, subject to the learning rule below. Effort follows the selected model's tier.
3. **Separate review from authorship.** A `review` task puts the author's engine in `avoid` and model family in `avoidFamilies`, so a different engine cannot silently supply the same family. The router still compares tier and price. It can fall back to the author's engine when no other eligible reviewer has quota.
4. **Classify the result.** Every terminal task gets an `outcome`, including tasks cancelled in the queue. Only successes and failures count toward routing. The latest completed review takes precedence. The recorded verification survives the 30-day expiry of tool events. The latest result for each distinct command after the last edit is kept with the delivery revision. Remote recipe checks and project finish actions also contribute to the verdict. An unrelated passing command cannot mask a failure. Completing a review or deciding a finding triggers recalculation.
5. **Escalate on failure.** When enabled in the Orchestrator, a routed task that fails a session, response or verification check can retry once on the next tier, up to strong and at most two escalations in a chain. Review findings go to the author. `wait_agent` follows the replacement. Direct SSH work, infrastructure failures and unknown outcomes skip model escalation.
6. **Learn from results.** The Orchestrator offers off, observe only (default) and on. Each task type, engine and model combination has a smoothed success rate of `(successes + 1) / (successes + failures + 2)`. With at least five outcomes on both sides and a gap of at least ten percentage points, the rate breaks same-tier ties before price. Observe mode records the alternative in `shadowRoute` without changing the selection. Compare that field with stored outcomes before enabling learning. The principal also sees verified rates in the orchestration prompt.

| Outcome | Evidence |
| --- | --- |
| `success` | Tests, type check, lint or build passed after the last edit, or the review was clean. |
| `failure` | The task failed, timed out, returned a broken response, received a bug or security finding that remains valid, or was replaced via `retry_of` or escalation. |
| `tainted` | Verification passed but the task removed existing test lines, added `.skip` or `.only`, or changed TypeScript, lint, CI or package script configuration. |
| `unverified` | There is insufficient evidence either way. |

## Observing delivery costs

Insights reports include `numbers.orchestration` for conversations with delegates. Queue duration covers creation to start. Execution time includes both the union of recorded intervals and the sum of delegate durations. The difference measures overlap. The report separates retries, measurement coverage, preparation, integration attempts and conflicts by task kind.

For priced editing attempts, `deliveryCosts` groups verified results by task, tier, engine and model. A route needs at least five attempts with full cost coverage and one accepted delivery to report cost per accepted change. Failed attempts contribute cost. Comparisons exclude best-of-N groups and only identify cheaper peers with equal or higher observed acceptance in the same task kind and tier. This session-level diagnostic excludes principal and reviewer spend. It does not change model selection.

When automatic delegation is enabled, the principal receives a suggested number of new editors based on available slots and recent conflicts. With at least three measured editing samples in the active Goal, the estimate also reserves one average editing attempt for integration against configured token and cost limits. This is advisory. Configured limits still apply.

## Limitations

Benchmark results depend on the harness, effort and tools. Vendors publish many of the scores themselves, independent results can disagree and rankings age. Even identical model names on two engines can mean different context windows, effort or system prompts. CodeBun therefore tracks outcomes by engine and model ID.

## Updating the catalog

1. A new version of an existing family inherits its profile and is marked `inherited`. Check the vendor's announcement and model page before updating `checkedVersion`, `tier`, `goodAt`, `facts` (including `price`), `sources` and `note`.
2. For a new family, the principal proposes a profile with `status: "proposed"` and sources. After user approval, copy it to the catalog with `status: "verified"`.
3. When a new frontier model appears, reassess older tiers and remove families absent from all catalogs.
4. Record a URL and access date for each claim. Omit families without reliable sources. Run `bun run typecheck` after editing.
