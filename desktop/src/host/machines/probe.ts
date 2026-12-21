import { type SshDestination } from "./ssh-password";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { MachineReport } from "../../contracts/machines";
import {
  browserCredentials,
  openConfiguredBrowser,
  workerAddress,
} from "../live/remote-browser";
import { MachineFailure, requestMachine } from "./channel";
import type { ProbeSubjects } from "./requests";

const TIMEOUT_MS = 12_000;
const telemetry = z.object({
  cpus: z.number().positive().optional(),
  freeMiB: z.number().nonnegative().optional(),
  freeDiskMiB: z.number().nonnegative().optional(),
  load: z.number().nonnegative().optional(),
  tools: z.array(z.string().max(50)).max(64).optional(),
  recovery: z.boolean().optional(),
});
const sshProbe = telemetry.extend({
  status: z.enum([
    "available",
    "install",
    "machine",
    "conflict",
    "unavailable",
  ]),
  platform: z.enum(["linux", "darwin"]),
  architecture: z.string(),
  browser: z.boolean(),
  runtimes: z.array(z.enum(["krun", "crun"])),
  hasImage: z.boolean(),
  hasAccount: z.boolean().optional(),
  images: z.array(z.string()).optional(),
  volumes: z.array(z.string()).optional(),
});

export async function probeSsh(
  address: SshDestination,
  action: "probe" | "prepare" = "probe",
  subjects: ProbeSubjects = {},
) {
  const reply = await requestMachine(address, { action, ...subjects });
  const probe = sshProbe.safeParse(reply);
  if (!probe.success) throw new MachineFailure("workerFailed");
  return probe.data;
}

export function machineProblem(failure: unknown): MachineReport {
  return {
    status: failure instanceof MachineFailure ? failure.status : "offline",
  };
}

export async function checkSsh(
  address: SshDestination,
): Promise<MachineReport> {
  const startedAt = Date.now();
  const probe = await probeSsh(address);
  const checkedAt = Date.now();
  return {
    cpus: probe.cpus,
    freeMiB: probe.freeMiB,
    latencyMs: checkedAt - startedAt,
    checkedAt,
    status: "connected",
    browser: probe.browser,
    podman: probe.runtimes.length > 0,
  };
}

export async function checkClient(directory: string): Promise<MachineReport> {
  const report = await inspectClient(directory);
  if (report.executor !== undefined)
    return {
      status: "connected",
      executor: report.executor,
      browser: report.browser,
    };
  return { status: "connected" };
}

export async function inspectClient(directory: string) {
  const endpoint = workerAddress(
    (await readFile(join(directory, "worker"), "utf8")).trim(),
  );
  endpoint.protocol = "https:";
  endpoint.pathname = "/v1/status";
  const response = await fetch(endpoint, {
    headers: { "X-CodeBun-Browser": "1" },
    tls: browserCredentials(directory),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 403 || response.status === 404) {
    const browser = await openConfiguredBrowser(directory, true);
    browser.close();
    return { executor: undefined, browser: undefined };
  }
  if (!response.ok) throw new MachineFailure("offline");
  return telemetry
    .extend({
      browser: z.boolean(),
      executor: z.boolean(),
      architecture: z.string().optional(),
      engines: z.array(z.string()).optional(),
    })
    .parse(await response.json());
}
