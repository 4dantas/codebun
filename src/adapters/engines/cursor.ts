import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "../../i18n/core";
import { nativeAuthStatus } from "../auth/native";
import { createNativeAuthenticationError } from "./native-authentication";
import type {
  AgentUsage,
  EngineAdapter,
  EventSink,
  NativeSession,
  Probe,
  SessionOptions,
} from "../../domain/types";
import { openAcpSession } from "./acp";
import { RpcProcess } from "./rpc";
import {
  cursorPickerCapabilities,
  listCursorModelOptions,
  readCursorModels,
} from "./cursor-models";
import { cursorUsage, usageFailure } from "./usage";
import { run } from "../process/process";

function readCursorAuthFile() {
  return Bun.file(
    join(
      process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "cursor",
      "auth.json",
    ),
  )
    .json()
    .catch(() => undefined);
}

function cursorDashboard(token: string) {
  return async (method: string, body: object = {}) => {
    const response = await fetch(
      `https://api2.cursor.sh/aiserver.v1.DashboardService/${method}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (response.status === 401 || response.status === 403)
      throw createNativeAuthenticationError("cursor");
    if (!response.ok) throw new Error(`unsupported: ${response.status}`);
    return response.json() as Promise<any>;
  };
}

async function readTeamMemberSpend(
  callDashboard: ReturnType<typeof cursorDashboard>,
) {
  const account = await callDashboard("GetMe");
  if (!account.teamId || !account.email || account.userId == null) return;
  const spend = await callDashboard("GetTeamSpend", {
    teamId: account.teamId,
    searchTerm: account.email,
    page: 1,
    pageSize: 5,
  });
  return { spend, userId: account.userId };
}

async function fetchCursorUsage(token: string): Promise<AgentUsage> {
  const callDashboard = cursorDashboard(token);
  const [period, team] = await Promise.allSettled([
    callDashboard("GetCurrentPeriodUsage"),
    readTeamMemberSpend(callDashboard),
  ]);
  const member = team.status === "fulfilled" ? team.value : undefined;
  const usage = cursorUsage(
    period.status === "fulfilled" ? period.value : undefined,
    member?.spend,
    member?.userId,
  );
  if (!usage.windows.length && period.status === "rejected")
    throw period.reason;
  return usage;
}

async function readCursorUsage(): Promise<AgentUsage> {
  try {
    const auth = await readCursorAuthFile();
    const token: unknown = auth?.accessToken;
    if (!token && auth?.storedIn) return cursorUsage(undefined);
    if (typeof token !== "string" || !token)
      throw createNativeAuthenticationError("cursor");
    return await fetchCursorUsage(token);
  } catch (error) {
    return usageFailure("cursor", error, t("usage.sourceCursor"));
  }
}

async function listModelsOverAcpIfSupported(executable: string, cwd: string) {
  const rpc = new RpcProcess(executable, ["acp"], cwd);
  try {
    await rpc.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: cursorPickerCapabilities },
      5000,
    );
    await rpc.request("authenticate", { methodId: "cursor_login" }, 5000);
    return await listCursorModelOptions(rpc);
  } catch {
    return [];
  } finally {
    await rpc.close();
  }
}

export class CursorAdapter implements EngineAdapter {
  readonly id = "cursor" as const;
  readUsage?: () => Promise<AgentUsage>;
  constructor(
    private executable?: string,
    usage = executable ? undefined : readCursorUsage,
  ) {
    this.readUsage = usage;
  }

  async seedModels(cwd: string) {
    const executable = this.executable || Bun.which("cursor-agent");
    if (!executable) return [];
    const acpModels = await listModelsOverAcpIfSupported(executable, cwd);
    if (acpModels.length) return acpModels;
    return (await readCursorModels(executable, cwd)).models;
  }

  async probe(): Promise<Probe> {
    const executable = Bun.which(this.executable || "cursor-agent");
    if (!executable)
      return {
        engine: this.id,
        available: false,
        auth: t("auth.official", { name: "cursor-agent" }),
        error: t("cursor.install"),
      };
    let version: string | undefined;
    try {
      const { stdout, code } = await run([executable, "--version"], {
        timeoutMs: 5000,
      });
      if (code === 0) version = stdout.toString().trim();
    } catch {}
    return {
      engine: this.id,
      executable,
      version,
      available: true,
      ...(await nativeAuthStatus(this.id, executable)),
    };
  }

  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    const executable = this.executable || Bun.which("cursor-agent");
    if (!executable) throw new Error(t("cursor.notFound"));
    return openAcpSession(
      {
        engine: this.id,
        executable,
        args: [...(options.model ? ["--model", options.model] : []), "acp"],
        authenticate: "cursor_login",
        defaultMode: "agent",
        modelFromCli: true,
        multiRoot: options.roots.length > 1,
        readModels: () => readCursorModels(executable, options.cwd),
        readUsage: this.readUsage,
      },
      options,
      sink,
    );
  }
}
