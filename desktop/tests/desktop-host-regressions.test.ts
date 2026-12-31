import { expect, mock, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../../src/adapters/storage/store";
import { t } from "../../src/i18n/core";
import { fakeAdapters, fixture, until } from "../../tests/helpers";
import type { ExecutorContext } from "../src/contracts/local-executor";
import type { Events } from "../src/contracts/protocol";
import { checkResources } from "../src/host/execution/executor-choices";
import type { ExecutorConfig } from "../src/host/execution/executor-config";
import { Host } from "../src/host/host";
import { nativeLink, readLines } from "../src/host/windows/native-link";

test("configure blocks a submit from the same native input chunk", async () => {
  const workspace = await fixture();
  const { host, native, drafts, toasts } = createSwitchHost(workspace);
  const prompt = "Wait for the new engine";
  try {
    await host.start();
    await host.handlers.ready(undefined);
    expect(host.core.conversation.engine).toBe("claude");

    const link = nativeLink(
      host.handlers as unknown as Parameters<typeof nativeLink>[0],
      () => {},
      (operation, error) => {
        throw new Error(operation, { cause: error });
      },
    );
    const input = new Blob([
      `${JSON.stringify({ id: 1, command: "configure", input: { engine: "codex" } })}\n` +
        `${JSON.stringify({ id: 2, command: "submit", input: { text: prompt } })}\n`,
    ]);
    await readLines(input.stream(), link.receive);
    await until(() => !host.core.switching);

    expect(toasts).toContainEqual({
      kind: "error",
      text: t("core.waitSwitch"),
    });
    expect(drafts).toEqual([{ text: prompt, attachments: [] }]);
    expect(
      native.claude.sessions.flatMap((session) => session.prompts),
    ).toEqual([]);
    expect(host.core.conversation.engine).toBe("codex");
  } finally {
    await host.shutdown();
    await workspace.cleanup();
  }
});

function createSwitchHost(workspace: Awaited<ReturnType<typeof fixture>>) {
  const statePath = join(workspace.directory, "state/db");
  const store = new Store(statePath);
  store.setPreference("engine", "claude");
  store.setPreference("engine-connected:claude", "1");
  store.setPreference("engine-connected:codex", "1");
  store.close();
  const native = fakeAdapters();
  const drafts: Events["restoreDraft"][] = [];
  const toasts: Events["toast"][] = [];
  const host = new Host({
    workspace: workspace.repo,
    statePath,
    native,
    plugins: [],
    rtk: { executable: null, home: workspace.directory },
    browser: { executable: null, home: workspace.directory },
    codegraph: { executable: null, home: workspace.directory },
    version: "test",
    invocation: { command: "true", args: [] },
    emit(event, payload) {
      if (event === "restoreDraft")
        drafts.push(payload as Events["restoreDraft"]);
      if (event === "toast") toasts.push(payload as Events["toast"]);
    },
    pickFolder: async () => undefined,
    pickFiles: async () => [],
    window: () => {},
    openExternal: () => {},
    newWindow: () => {},
  });
  return { host, native, drafts, toasts };
}

const executorContext: ExecutorContext = {
  engine: "codex",
  projectId: "project",
  conversationId: "conversation",
  internet: true,
  lan: false,
  credentials: false,
};
const executorConfig: ExecutorConfig = {
  runtime: "crun",
  images: { codex: "localhost/agent:1" },
  secrets: {},
};

test.each([
  { network: "egress", isAvailable: true, status: "ready", probes: 1 },
  { network: "egress", isAvailable: false, status: "network", probes: 1 },
  { network: undefined, isAvailable: false, status: "missing", probes: 0 },
] as const)(
  "executor reports $status with $probes network probes",
  async ({ network, isAvailable, status, probes }) => {
    const probeNetwork = mock<() => string[] | undefined>().mockReturnValueOnce(
      isAvailable ? [] : undefined,
    );
    const report = await checkResources(
      executorContext,
      { ...executorConfig, internetNetwork: network },
      async ([resource]) => (resource === "network" ? probeNetwork() : []),
    );
    expect(report).toEqual({ status });
    expect(probeNetwork).toHaveBeenCalledTimes(probes);
  },
);
