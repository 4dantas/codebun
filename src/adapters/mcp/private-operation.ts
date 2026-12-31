import { z } from "zod";
import type { Coordinator, Actor } from "../../application/coordinator";
import { isLocalPage } from "../../domain/autopilot/critical-actions";
import { activeRoot } from "../../domain/workspace";
import { t } from "../../i18n/core";
import { autopilotScreenName } from "./autopilot";
import { approvePrivateUse, assertPrivateActor, validatePrivateValue } from "./private-approval";
import { isSecretName } from "./named-secrets";
import { preparePrivateCommand, privateCommandSchema, visibleText } from "./private-command";
import { preparePrivateHttps, privateHttpsSchema } from "./private-https";

const privateFieldSchema = z.object({ origin: visibleText, selector: visibleText }).strict();
const autopilotFieldSchema = privateFieldSchema.extend({ screenName: autopilotScreenName.optional() }).strict();
const MAX_LABEL_LENGTH = 100;
const MAX_PURPOSE_LENGTH = 400;
const MAX_OPERATION_LENGTH = 8192;
export const privateOperationSchema = z
  .object({
    label: z.string().trim().min(1).max(MAX_LABEL_LENGTH).pipe(visibleText),
    purpose: z.string().trim().max(MAX_PURPOSE_LENGTH).pipe(visibleText).optional(),
    name: z.string().refine(isSecretName).optional(),
    https: privateHttpsSchema.optional(),
    command: privateCommandSchema.optional(),
    browser: privateFieldSchema.optional(),
    autopilot: autopilotFieldSchema.optional(),
  })
  .strict();

type PrivateRequest = z.infer<typeof privateOperationSchema>;
type PreparedUse = {
  kind: "https" | "command" | "browser" | "autopilot";
  destination: string;
  operation: string;
  screenId?: string;
  cancelled?: AbortSignal;
  execute(secret: string): Promise<{ status: number } | { exitCode: number } | { filled: true }>;
  dispose?(): Promise<unknown>;
};

function assertDirectMachine(core: Coordinator, machineId: string) {
  const machine = core.machines?.list().find((candidate) => candidate.id === machineId);
  if (!machine?.enabled || machine.kind !== "ssh" || !machine.directAllowed)
    throw new Error(t("mcp.secretCancelled"));
}

function prepareCommand(
  core: Coordinator,
  actor: Actor,
  command: NonNullable<PrivateRequest["command"]>,
): PreparedUse {
  if (actor !== core.main || core.executionMode?.("principal") === "isolated")
    throw new Error(t("mcp.secretCancelled"));
  const machineId = command.machine_id;
  if (machineId) assertDirectMachine(core, machineId);
  const prepared = preparePrivateCommand(command, {
    cwd: actor.metrics?.cwd ?? activeRoot(core.conversation.workspace).path,
    remote: core.machines?.preparePrivateCommand,
  });
  return {
    kind: "command",
    destination: prepared.destination,
    operation: prepared.operation,
    async execute(secret) {
      if (machineId) assertDirectMachine(core, machineId);
      const { exitCode } = await prepared.execute(secret);
      return { exitCode };
    },
  };
}

async function prepareAutopilotField(
  core: Coordinator,
  actor: Actor,
  { origin, selector, screenName }: NonNullable<PrivateRequest["autopilot"]>,
): Promise<PreparedUse> {
  const isExactOrigin = URL.canParse(origin) && new URL(origin).origin === origin;
  const isProtected = isExactOrigin && (origin.startsWith("https://") || isLocalPage(origin));
  if (!core.autopilot?.canUse(actor.id) || !isProtected || !selector.trim())
    throw new Error(t("control.browserUnavailable"));
  const field = await core.autopilot.prepareSecret(actor.id, { origin, selector, submits: true }, screenName);
  return {
    kind: "autopilot",
    destination: origin,
    operation: selector,
    screenId: field.screenId,
    cancelled: field.cancelled,
    execute: (secret) => field.execute(secret),
    dispose: () => field.dispose(),
  };
}

const isOwnEditingTask = (actor: Actor) => !!actor.task?.editing && actor.task.id === actor.id;

const isSecureField = ({ origin, selector }: NonNullable<PrivateRequest["browser"]>) =>
  !!selector.trim() && origin.startsWith("https://") && new URL(origin).origin === origin;

async function prepareBrowserField(
  core: Coordinator,
  actor: Actor,
  browser: PrivateRequest["browser"],
): Promise<PreparedUse> {
  const browsers = core.taskBrowsers;
  if (!browser || !browsers?.preparePrivateField || !isOwnEditingTask(actor) || !isSecureField(browser))
    throw new Error(t("control.browserUnavailable"));
  const field = await browsers.preparePrivateField(actor.id, browser.origin, browser.selector);
  return { kind: "browser", destination: browser.origin, operation: browser.selector, ...field };
}

async function prepareUse(core: Coordinator, actor: Actor, request: PrivateRequest): Promise<PreparedUse> {
  const { https, command, browser, autopilot } = request;
  if ([https, command, browser, autopilot].filter(Boolean).length !== 1) throw new Error(t("mcp.invalidToolInput"));
  if (command) return prepareCommand(core, actor, command);
  if (autopilot) return prepareAutopilotField(core, actor, autopilot);
  if (https && actor === core.main && core.executionMode?.("principal") !== "isolated")
    return { kind: "https", ...preparePrivateHttps(https) };
  return prepareBrowserField(core, actor, browser);
}

export async function usePrivateValue(core: Coordinator, actorId: string, params: unknown) {
  const actor = core.requireActor(actorId);
  assertPrivateActor(core, actor);
  const parsed = privateOperationSchema.safeParse(params);
  if (!parsed.success) throw new Error(t("mcp.invalidToolInput"));
  const prepared = await prepareUse(core, actor, parsed.data).catch(() => {
    throw new Error(t("mcp.privateUnavailable"));
  });
  try {
    const { kind, destination, operation, screenId, cancelled } = prepared;
    if (/\p{Cf}/u.test(operation + destination) || operation.length > MAX_OPERATION_LENGTH)
      throw new Error(t("mcp.invalidToolInput"));
    const { secret } = await approvePrivateUse(core, actor, {
      kind,
      destination,
      operation,
      ...(screenId ? { screenId } : {}),
      label: parsed.data.label,
      purpose: parsed.data.purpose,
      name: parsed.data.name,
      cancelled,
    });
    try {
      if ((kind === "https" || kind === "command") && core.executionMode?.("principal") === "isolated")
        throw new Error(t("mcp.secretCancelled"));
      const outcome = await prepared.execute(validatePrivateValue(secret));
      if ("status" in outcome) return { status: outcome.status };
      if ("exitCode" in outcome) return { exitCode: outcome.exitCode };
      return { filled: outcome.filled };
    } catch {
      throw new Error(t("mcp.privateFailed"));
    }
  } finally {
    await prepared.dispose?.();
  }
}
