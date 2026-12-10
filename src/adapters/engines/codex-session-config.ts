import { codexOriginOverrides } from "../workspace/context";
import type { SessionOptions } from "../../domain/types";
import { codexAppServerArgs } from "./codex-app-server";

export function codexSessionArgs(bridge: SessionOptions["bridge"]) {
  const args = [
    ...codexAppServerArgs,
    "-c",
    "features.default_mode_request_user_input=true",
  ];
  if (!bridge) return args;
  for (const [key, setting] of Object.entries({
    command: bridge.command,
    args: bridge.args,
    ...Object.fromEntries(
      Object.entries(bridge.env).map(([variable, variableValue]) => [
        `env.${variable}`,
        variableValue,
      ]),
    ),
  }))
    args.push("-c", `mcp_servers.codebun.${key}=${JSON.stringify(setting)}`);
  return args;
}

export async function codexThreadConfig(options: SessionOptions) {
  const config = await codexOriginOverrides(options.originCwd, options.cwd);
  if (options.readOnly) config["features.multi_agent"] = false;
  for (const [name, server] of Object.entries(options.mcp || {})) {
    const prefix = `mcp_servers.${name}`;
    if (server.type === "stdio") {
      config[`${prefix}.command`] = server.command;
      config[`${prefix}.args`] = server.args || [];
      for (const [key, variableValue] of Object.entries(server.env || {}))
        config[`${prefix}.env.${key}`] = variableValue;
    } else {
      config[`${prefix}.url`] = server.url;
      config[`${prefix}.http_headers`] = server.headers || {};
    }
  }
  return config;
}

export function codexThreadParams(
  options: SessionOptions,
  config: Awaited<ReturnType<typeof codexThreadConfig>>,
) {
  return {
    config,
    cwd: options.cwd,
    model: options.model,
    approvalPolicy: "never",
    sandbox: options.readOnly ? "read-only" : "danger-full-access",
    developerInstructions: [
      typeof config.developer_instructions === "string"
        ? config.developer_instructions
        : "",
      options.instructions,
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}
