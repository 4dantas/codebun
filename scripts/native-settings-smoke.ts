import { nativeAdapters } from "../src/adapters/engines";
import type { NativeSession } from "../src/domain/types";
import { withTimeout } from "../src/adapters/engines/model-settings";
const cwd = process.argv[2] || process.cwd();
const adapters = nativeAdapters();
const reports = await Promise.all(
  Object.values(adapters).map(async (adapter) => {
    let session: NativeSession | undefined;
    try {
      const [opened, usage] = await Promise.all([
        withTimeout(
          adapter.open(
            {
              actorId: `metadata:${adapter.id}`,
              cwd,
              originCwd: cwd,
              roots: [cwd],
              mode: "plan",
              instructions:
                "Metadata-only smoke. No model prompts will be sent.",
            },
            {
              emit() {},
              async ask() {
                return { allow: false };
              },
            },
          ),
          25000,
        ),
        adapter.readUsage?.(cwd),
      ]);
      session = opened;
      return {
        engine: adapter.id,
        selectedModel: session.capabilities.selectedModel,
        effort: session.capabilities.effort,
        modelOptions: session.capabilities.modelOptions,
        usage,
        inferenceTurns: 0,
      };
    } catch (error) {
      return {
        engine: adapter.id,
        error:
          error instanceof Error
            ? error.message
            : "Native metadata unavailable",
        inferenceTurns: 0,
      };
    } finally {
      await session?.close();
    }
  }),
);
console.log(JSON.stringify(reports, null, 2));
if (reports.some((report) => "error" in report)) process.exitCode = 1;
