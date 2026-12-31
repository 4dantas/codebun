#!/usr/bin/env bun
import { systemLocale } from "./i18n";
import { setCoreLocale, t } from "./i18n/core";
import { runNativeLogin } from "./adapters/auth/native";
import { nameProcess } from "./adapters/process/process-name";
import { fileURLToPath } from "node:url";
import { nativeAdapters } from "./adapters/engines";
import { RegistryAgents } from "./adapters/engines/registry/registry-agents";
import { errorMessage, isBuiltinEngine, isEngine, isRegistryEngine } from "./domain/types";
import { CODEBUN_VERSION } from "./domain/version";
export const VERSION = CODEBUN_VERSION;
export function invocation() {
  return {
    command: process.execPath,
    args: process.execPath.endsWith("bun") ? [fileURLToPath(import.meta.url)] : [],
  };
}
const usage = () => `CodeBun ${VERSION}

${t("cli.usage")}: cb doctor [--json]
     cb login <codex|claude|antigravity|cursor|opencode|acp:qwen-code|acp:kimi-code|acp:registry-id>

${t("cli.desktop")}`;
const processNames: Record<string, string> = {
  "mcp-bridge": "codebun-mcp",
  "mcp-proxy": "codebun-mcp-proxy",
  "mcp-relay": "codebun-mcp-relay",
};

const serverCommands: Record<string, (argumentsList: string[]) => Promise<unknown>> = {
  "mcp-bridge": async ([, mode, target]) => {
    if (mode === "private" && target) {
      const { startPrivateRelay } = await import("./adapters/mcp/private-relay");
      return startPrivateRelay(target);
    }
    const { startBridge } = await import("./adapters/mcp/bridge");
    await startBridge();
  },
  "mcp-proxy": async () => {
    const { startMcpProxy } = await import("./adapters/mcp/proxy");
    await startMcpProxy();
  },
  "mcp-relay": async ([, engine]) => {
    const { startMcpRelay } = await import("./adapters/mcp/oauth/relay");
    await startMcpRelay(engine);
  },
};

async function main() {
  setCoreLocale(systemLocale(Bun.env));
  const argumentsList = process.argv.slice(2);
  const subcommand = argumentsList[0] ?? "";
  await nameProcess(
    Object.hasOwn(processNames, subcommand) ? processNames[subcommand]! : "codebun-cli",
  );
  if (Object.hasOwn(serverCommands, subcommand))
    return serverCommands[subcommand]!(argumentsList);
  return runUserCommand(argumentsList);
}

async function runUserCommand(argumentsList: string[]) {
  const [subcommand, engine] = argumentsList;
  if (argumentsList.includes("--version")) {
    console.log(`cb ${VERSION}`);
    return;
  }
  if (argumentsList.includes("--help") || subcommand === "help") {
    console.log(usage());
    return;
  }
  if (subcommand === "login") return logIn(engine);
  if (subcommand === "doctor") return diagnoseAgents(argumentsList.includes("--json"));
  console.log(usage());
  if (argumentsList.length) process.exitCode = 1;
}

async function logIn(engine: string | undefined) {
  if (!engine || !isEngine(engine))
    throw new Error(t("cli.loginHelp"));
  if (isRegistryEngine(engine)) {
    const registry = new RegistryAgents();
    if (!isBuiltinEngine(engine) && !registry.installed().some((agent) => agent.engine === engine))
      throw new Error(t("auth.notInstalled", { name: engine }));
  }
  await runNativeLogin(engine);
  console.log(t("cli.loggedIn", { engine }));
}

async function diagnoseAgents(asJson: boolean) {
  const adapters = nativeAdapters();
  for (const adapter of new RegistryAgents().adapters()) adapters[adapter.id] = adapter;
  const probes = await Promise.all(
    Object.values(adapters).map((adapter) => adapter.probe()),
  );
  if (asJson)
    console.log(
      JSON.stringify(
        {
          codebun: VERSION,
          platform: process.platform,
          architecture: process.arch,
          bun: Bun.version,
          agents: probes,
        },
        null,
        2,
      ),
    );
  else {
    console.log(
      `CodeBun ${VERSION} · ${process.platform}/${process.arch} · Bun ${Bun.version}`,
    );
    for (const probe of probes)
      console.log(
        `${probe.available ? "✓" : "✕"} ${probe.engine}: ${probe.version || t("cli.missing")}\n  ${probe.error || probe.auth}`,
      );
  }
}

if (import.meta.main)
  main().catch((error) => {
    console.error(`CodeBun: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
