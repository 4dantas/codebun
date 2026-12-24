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

## Public data

[models.dev](https://models.dev) (MIT) supplies prices, context size, image input and Terminal-Bench scores. The [desktop host](../desktop/src/host/windows/host-window.ts) refreshes [these facts](../src/application/public-models.ts) at most once a day, keeps the last good copy for offline use and sends nothing but the download request. `CODEBUN_NO_UPDATE=1` turns the download off. Only entries listed by the vendor itself count, and a price from this source replaces the catalog's for that exact version. When sizes of the same version have different prices, the price is left out.

An offered model without a profile but with a score on the latest widely reported Terminal-Bench version becomes a `proposed` profile. Its tier comes from its share of the top score: 90% or more is strong, 75% or more is balanced and the rest is fast. It takes part in profile routing only after the user approves it. Models listed as `provider/model`, as in OpenCode, are not proposed because they can bill by API. A rejected family is not proposed again.

## New versions

When an engine starts offering a newer version of a family, [succession](../src/application/model-succession.ts) applies everywhere a model is chosen:

- Delegated tasks use the newest version. With learning on, the router returns to the previous version if both have at least ten deliveries and the new one's acceptance rate is at least 20 percentage points lower.
- A conversation moves to the new version on its next turn and the chat records the change. If the new version cannot be opened, the conversation stays on the current one until the session is opened again.
- Allowed model lists accept the new version of a listed model, unless that version was already offered and left out when the list was saved.
- A conversation or list does not move to a version that is known to cost more. A user who picks an older version while the newer one is offered keeps it.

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
2. **Rank candidates.** Prefer the nearest tier, then the higher tier at equal distance. Within a tier, compare price, remaining quota and preferred engine in that order. The learning rule below can then replace the first choice. Effort follows the selected model's tier.
3. **Separate review from authorship.** A `review` task puts the author's engine in `avoid` and model family in `avoidFamilies`, so a different engine cannot silently supply the same family. The router still compares tier and price. It can fall back to the author's engine when no other eligible reviewer has quota.
4. **Classify the result.** Every terminal task gets an `outcome`, including tasks cancelled in the queue. The latest completed review takes precedence. The recorded verification survives the 30-day expiry of tool events. The latest result for each distinct command after the last edit is kept with the delivery revision. Remote recipe checks and project finish actions also contribute to the verdict. An unrelated passing command cannot mask a failure. Completing a review or deciding a finding triggers recalculation.
5. **Escalate on failure.** When enabled in the Orchestrator, a routed task that fails a session, response or verification check can retry once on the next tier, up to strong and at most two escalations in a chain. Review findings go to the author. `wait_agent` follows the replacement. Direct SSH work, infrastructure failures and unknown outcomes skip model escalation.
6. **Learn from results.** The Orchestrator offers off, observe only (default) and on. [Evidence](../src/domain/models/evidence.ts) combines the acceptance rate, `(accepted + 1) / (attempts + 2)`, with the list-price cost of each accepted delivery, for each task type, engine and model. It needs five deliveries, at least three of them with a known cost to compare costs. A new version starts with half of the previous version's evidence, up to ten deliveries. Among the alternatives at the same tier or above, the one with the lowest cost per accepted delivery replaces the default when an accepted delivery costs at least 15% less without losing more than five percentage points of acceptance, or when acceptance is at least ten points higher and costs at most 25% more. Without cost data only the same tier competes. A default without enough deliveries is kept, so new models get tried. Observe mode records the alternative in `shadowRoute` without changing the selection. The principal also sees accepted deliveries and average cost in the orchestration prompt.

What happened to the change decides whether a delivery counts as accepted:

| Delivery | Accepted share |
| --- | --- |
| Applied | 1 |
| Applied with a `failure` outcome, such as open review findings | 0.5 |
| Discarded, or replaced via `retry_of` or escalation | 0 |
| Not applied yet | 1 for `success`, 0 for `failure`, otherwise not counted |
| Applied after weakening its own checks, other than editing existing tests | Not counted, or 0.5 with a `failure` outcome |
| Read-only task | Counts only when its review findings were accepted or invalidated |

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
