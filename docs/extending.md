# Extending CodeBun

This contributor guide covers the built-in extension points. Start with the [runtime flows](architecture.md#how-extensions-reach-a-session-or-a-screen) to see which contract fits. Desktop features and built-in engine adapters ship with CodeBun. Users can also install [ACP agents](#agents-from-the-acp-registry), configure [MCP servers and skills](agent-extensions.md) and enable managed tools at runtime.

For a built-in contribution, follow these steps.

1. **Declare** it in a manifest or definition: plain data that says what the extension is.
2. **Implement** it behind a contract the centre already knows (a port, a service type, an adapter interface).
3. **Register** it in one table.
4. **Test** it without reaching outside the process.

The code is organised in layers, described in [Layers](architecture.md#layers). The centre (`src/domain`, `src/application`) never imports the edge (`src/adapters`, the desktop host, the native interface). `tests/architecture-guards.test.ts` enforces the direction in TypeScript and in Rust, and `tests/fixtures/architecture-known-violations.json` is empty: a new dependency in the wrong direction fails the suite.

| To add | Declare in | Register in |
|---|---|---|
| A [feature](#feature) of the desktop app | `manifest.ts` in its own folder under `desktop/src/features` | `hostFeatures` in `desktop/src/features/registry.host.ts`, `feature_screens!` in `desktop/native/src/screens/mod.rs` |
| An [agent engine](#agent-engine) | `agentManifests` in `src/adapters/engines/manifest.ts` | `nativeAdapters` in `src/adapters/engines/index.ts` |
| A [managed tool](#managed-tool) | an adapter that implements `ManagedTool` | `src/composition/local-coordinator.ts`, `desktop/src/host/composition/managed-tools.ts`, `desktop/native/src/screens/extensions/catalog.rs` |
| A [slash command](#slash-command) | `commandDefinitions` in `src/presentation/commands/slash-commands.ts` | `commandHandlers` in `src/presentation/commands/commands.ts` |
| An [MCP tool](#mcp-tool) | `src/adapters/mcp/bridge-tools.ts` | `src/adapters/mcp/control-operations.ts` |
| A [theme](#theme) | `themes` in `desktop/src/contracts/themes.ts` | the same array, `THEMES` in `desktop/native/src/screens/palette/commands.rs` |
| Any other [port and adapter](#port-and-adapter) | `src/ports` | `src/composition` |

## Feature

A feature is a capability of the desktop app: a host service in TypeScript and, usually, a native screen in Rust. Source control, the problems list, the dashboard and the whiteboard are features. The user turns each one on or off in the Extensions screen.

1. Create a folder under `desktop/src/features` named after the feature id (lowercase letters, digits and hyphens).
2. Write `manifest.ts` with `defineFeature`. The manifest carries everything the interface shows about the feature, so the native side holds no copy of its name, icon or order:

   ```ts
   import { defineFeature } from "../api/manifest";

   export default defineFeature({
     id: "dashboard",
     icon: "ChartColumn",
     contributes: ["view"],
     name: { pt: "Painel", en: "Dashboard" },
     description: { pt: "Métricas de tokens, custo, agentes e ferramentas.", en: "Tokens, cost, agents and tools at a glance." },
     view: { group: "settings", order: 2, keywords: "dashboard painel métricas metrics custos cost" },
   });
   ```

   `FeatureManifest` in `desktop/src/features/api/manifest.ts` lists the fields: `view` for a navigable screen, `panel` for a tab in the bottom panel, `settings` for a section in Settings, `commands` for palette entries, `requiresEnabledFlag` for native surfaces that appear only when `Snapshot.features` lists the feature as on (a registered feature is on until the user turns it off), and `isHiddenFromCatalog` for an internal service. A manifest with a `view` or a `settings` section must name an `icon`.
3. Write `shared.ts` with the request and event types the two halves exchange, and `host.ts` with the service, typed by `FeatureService` from `desktop/src/features/api/host.ts`. The service receives what it needs from the host through the context declared in that file; it does not import the host.
4. Register the manifest and the lazy import of the service in `hostFeatures` in `desktop/src/features/registry.host.ts`.
5. Write the screen in a module under `desktop/native/src/screens` and add one line to `feature_screens!` in `desktop/native/src/screens/mod.rs`, binding the feature id to its view, panel and settings constructors:

   ```rust
   dashboard => ("dashboard", Some(dashboard::view), None, None),
   ```

   The title bar, the palette, the panel header and Settings read the label, icon, order and commands from the manifest the host sends in `Snapshot.featureManifests`. A screen talks to its service through the `plugin` host command and receives its events as `ModelEvent::Other("plugin", …)`.

Rules: a feature imports only `desktop/src/features/api` and its own folder, and the host reaches a feature only through the registry. A feature never adds an approval or a review step to an agent's work. [Copiloto](computer-control.md) is the exception: it asks before an agent starts using the person's screens, mouse and keyboard, and before critical actions on them. [Autopiloto](autopilot.md) follows the same rule for critical steps on public websites. `desktop/src/features/README.md` has the service lifecycle, the message contract and the checks.

## Agent engine

An agent engine is a coding agent CodeBun can run as a principal or as a delegate. The user connects or disconnects each engine; a disconnected engine gets no session and no turn, and only the version and sign-in probes run its executable.

1. Add the id to `engines` in `src/domain/types.ts`. `BuiltinEngineId` derives from it, and every table keyed by `Record<BuiltinEngineId, …>` stops compiling until it has the new entry, which is how the compiler lists the places to visit. Code that holds any `EngineId` reads per-agent data through `agentManifest(engine)`, never by indexing `agentManifests`.
2. Add the `AgentManifest` to `agentManifests` in `src/adapters/engines/manifest.ts`. The manifest is the only place that holds per-agent data: executable and login arguments, config directory, instruction and MCP config files, capabilities, and the `display` block (description, brand colours, icon file) the interface draws from.
3. Put the icon named in `display.icon` in `desktop/native/assets/providers` for the native interface and the same file in `assets/providers` for the phone page. Both draw the agent from the manifest alone, and `tests/agent-manifest.test.ts` fails when the two files differ.
4. Implement `EngineAdapter` from `src/domain/types.ts` in `src/adapters/engines` and add it to `nativeAdapters` in `src/adapters/engines/index.ts`.

Rules: authentication and session behaviour that belong to the agent stay in its adapter. Tests drive adapters with simulated processes and never run the real agent binary, because a real login or logout changes the developer's account.

### Agents from the ACP registry

Besides the built-in engines, the user can install any agent listed in the official ACP registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) from Extensions → Agents → "Add from the ACP registry". No code change is needed per agent.

- An installed agent is the engine `acp:<registry id>`. `EngineId` is `BuiltinEngineId | acp:<id>`; the id is checked by `isRegistryEngine` (`registryEnginePattern`), and SQLite, preferences and `spawn_agent` store and accept it like any other engine id. A conversation or preference that names an agent that is no longer installed opens as "not connected" instead of failing.
- `src/adapters/engines/registry/catalog.ts` reads the registry, drops entries with unsafe ids, non-HTTPS archives or `npx`/`uvx` packages without an exact version, and picks the distribution for this system: a `binary` build for `<os>-<arch>` first, then `npx`, then `uvx`.
- `src/adapters/engines/registry/installation.ts` installs into `<state>/agents/<id>/` (`~/.local/state/codebun/agents` by default, next to the other managed tools). A binary archive is downloaded through `downloadVerified` (`src/adapters/process/verified-download.ts`), which checks the SHA-256 whenever the registry gives one, is unpacked with `tar` or `unzip` into a staging folder, and becomes `<id>/<version>/`; `<id>/install.json` records the command, arguments and environment. `npx` and `uvx` agents record the pinned package and start through the runner. A failed or cancelled install keeps the version already installed; removing deletes `<id>/`.
- `RegistryAgents` (`src/adapters/engines/registry/registry-agents.ts`) lists the registry with the installed version, an available update and install errors, and gives one `RegistryAgentAdapter` per installed agent. The adapter opens the agent through the shared ACP session in `src/adapters/engines/acp.ts`; its probe only checks that the command exists and reports the installed version, so it never runs the agent.
- `registryAgentManifest` builds the manifest of an installed agent from the registry entry, with the generic `acp.svg` icon. `AgentConnections` adds and drops these adapters when the installed list changes, so connect, disconnect, the engine picker and delegation treat them like the built-in engines. Task routing never picks them, because they have no model profiles: they run when chosen as principal or named in `spawn_agent` with `engine: "acp:<id>"`.
- The host commands are `agentRegistryList`, `agentRegistryInstall`, `agentRegistryCancel` and `agentRegistryRemove`; the dialog lives in `desktop/native/src/screens/extensions/agent_registry.rs`. A search filters the registry already read; only opening the dialog reads it again.

## Managed tool

A managed tool prepares agent sessions. CodeBun installs Lightpanda, CodeGraph and RTK from their GitHub releases through `src/adapters/updates/verified-release-asset.ts`, which checks the published SHA-256, and turns each one on after a successful install.

1. Implement `ManagedTool` from `src/ports/managed-tool.ts` in an adapter under `src/adapters`. It extends `SessionPreparer` from `src/ports/session-tools.ts`: `prepare` runs before a session opens, and `status`, `setEnabled` and optional installation methods back the card in the Extensions screen.
2. Add it to the session tools in `src/composition/local-coordinator.ts`. The order of that list is the order in which sessions are prepared.
3. Add its entry to `createHostManagedTools` in `desktop/src/host/composition/managed-tools.ts`, which creates the tool for the desktop host and shuts it down with it.
4. Add its card to the list in `desktop/native/src/screens/extensions/catalog.rs`, which still names each managed tool.

Rules: downloads, processes and files stay in the adapter; the application layer sees only the port.

## Slash command

A slash command is typed in the composer (`/model`, `/agent`) and also listed in the palette.

1. Add a definition to `commandDefinitions` in `src/presentation/commands/slash-commands.ts`: the name, the key of its description, how it behaves (`menu`, `argument` or `explicit`) and an optional argument hint.
2. Add the description under the same key in each language catalog in `src/i18n/messages`.
3. Add the executor to `commandHandlers` in `src/presentation/commands/commands.ts`. The record is typed by the definitions, so a command without an executor, or an executor without a command, does not compile.

The host sends the catalog to the window once, in the `slashCommands` event, and the composer and the palette read it from memory. No Rust file changes.

## MCP tool

An MCP tool is what an agent calls to talk to CodeBun: delegate a task, read the goal, save a memory.

1. Declare the tool, its description and its input schema in the matching `register…Tools` function in `src/adapters/mcp/bridge-tools.ts`. The description is the agent's only documentation, so write it as an instruction.
2. Handle the tool name in `src/adapters/mcp/control-operations.ts`, which runs inside the host with access to the coordinator.

Rules: validate the input with the schema, decide in `isToolShownTo` in `src/adapters/mcp/bridge.ts` which session roles see the tool, and never rename a tool agents already use in prompts.

Exposure per engine: Claude Code defers tools by itself, so it sees every tool directly. For `codex`, `cursor` and `antigravity` (`enginesWithProgressiveTools` in `src/domain/types.ts`) a main or delegate session lists only the tools in `DIRECT_TOOL_NAMES` (`src/adapters/mcp/tool-exposure.ts`) plus `tool_search` (finds tools by name or description, up to 10 results within 8 KB, with their input schema) and `tool_call` (validates the arguments against the schema and forwards them like a direct call). A new tool is deferred unless its name is added to `DIRECT_TOOL_NAMES`; add it there only when prompts name it and the main flow depends on it. The bridge learns the engine from `CODEBUN_CONTROL_ENGINE`, set in `ControlServer.bridgeFor`.

Delegation never widens permission: `spawn_agent` with `editing` is refused in Plan mode, by the call attendant, by side questions and by a delegate that is itself read-only, and a delegate session opens in `code` mode only when it is editing, otherwise in `plan`.

## Theme

1. Add the theme metadata and palettes to `desktop/src/contracts/theme-catalog.json`. Register the id in `ThemeId` and call `defineTheme` with the scheme and preview swatches in `desktop/src/contracts/themes.ts`.

2. Add its entry to `THEMES` in `desktop/native/src/screens/palette/commands.rs`, which lists the themes the palette offers.

The host sends the catalog to the window in the `themes` event and the native theme derives every component colour from the definition. A theme defines colours only; it does not change layout or behaviour.

## Port and adapter

Anything else that reads or writes outside the process (a file format, a service, another program) follows the same pattern as the kinds above.

1. Declare the port in `src/ports`, in the words of the use case that needs it. A port may depend on domain types and other ports.
2. Implement it in an adapter under `src/adapters`.
3. Hand the adapter to the centre in `src/composition/local-coordinator.ts` for the core, or in `desktop/src/host/composition` for the desktop host.

A port exists where there is a boundary with IO or a third party. A plain function is injected as a function, not wrapped in an interface.

## Before you open the pull request

Run each of these on its own:

- `bun run typecheck` and `bun run test` at the root.
- `bun run typecheck` and `bun run test` inside `desktop`.
- `desktop/native/scripts/build.sh test` when a Rust file changed.
- `bun test tests/clean-code-guards.test.ts tests/legacy-guards.test.ts tests/architecture-guards.test.ts` after staging the files, because the guards read tracked files.

`AGENTS.md` has the rules every change follows. The ones that catch newcomers: names say what things are and replace comments, code carries no comments, a contract read by another process is renamed on both sides in the same commit, and a refactor changes no behaviour and no visible text.
