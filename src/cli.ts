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
async function main() {
  setCoreLocale(systemLocale(Bun.env));
  const argumentsList = process.argv.slice(2);
  const [subcommand, engineArgument] = argumentsList;
  await nameProcess(
    subcommand === "mcp-bridge"
      ? "codebun-mcp"
      : subcommand === "mcp-proxy"
        ? "codebun-mcp-proxy"
        : subcommand === "mcp-relay"
          ? "codebun-mcp-relay"
          : "codebun-cli",
  );
  if (subcommand === "mcp-bridge") {
    const { startBridge } = await import("./adapters/mcp/bridge");
    await startBridge();
    return;
  }
  if (subcommand === "mcp-proxy") {
    const { startMcpProxy } = await import("./adapters/mcp/proxy");
    await startMcpProxy();
    return;
  }
  if (subcommand === "mcp-relay") {
    const { startMcpRelay } = await import("./adapters/mcp/oauth/relay");
    await startMcpRelay(engineArgument);
    return;
  }
  if (argumentsList.includes("--version")) {
    console.log(`cb ${VERSION}`);
    return;
  }
  if (argumentsList.includes("--help") || subcommand === "help") {
    console.log(usage());
    return;
  }
  if (subcommand === "login") {
    const engine = engineArgument;
    if (!engine || !isEngine(engine))
      throw new Error(t("cli.loginHelp"));
    if (isRegistryEngine(engine)) {
      const registry = new RegistryAgents();
      if (!isBuiltinEngine(engine) && !registry.installed().some((agent) => agent.engine === engine))
        throw new Error(t("auth.notInstalled", { name: engine }));
    }
    await runNativeLogin(engine);
    console.log(t("cli.loggedIn", { engine }));
    return;
  }
  if (subcommand === "doctor") return diagnoseAgents(argumentsList.includes("--json"));
  console.log(usage());
  if (argumentsList.length) process.exitCode = 1;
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
