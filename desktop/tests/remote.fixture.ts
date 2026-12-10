import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { fixture, fakeAdapters } from "../../tests/helpers";
import { Host } from "../src/host/host";
import { RemoteConnection } from "../src/host/services/remote";
const harness = await fixture();
const second = join(harness.directory, "api");
await mkdir(second);
const workspace = join(harness.directory, "qa.code-workspace");
await Bun.write(
  workspace,
  JSON.stringify({
    folders: [
      { name: "Web", path: harness.repo },
      { name: "API", path: second },
    ],
  }),
);
const host = new Host({
  version: "fixture",
  invocation: { command: "true", args: [] },
  workspace,
  statePath: join(harness.directory, "state/db"),
  native: fakeAdapters(),
  rtk: { executable: null, home: join(harness.directory, "home") },
  emit() {},
  pickFolder: async () => undefined,
  pickFiles: async () => [],
  window() {},
  openExternal() {},
  newWindow() {},
  zoom() {},
});
await host.start();
host.plugins.setConnected("codex", true);
host.core.conversation.title = "Validação no celular";
host.core.store.saveConversation(host.core.conversation);
const remote = new RemoteConnection({
  assets: resolve(import.meta.dir, "../dist"),
  addresses: () => [{ name: "fixture", address: "127.0.0.1" }],
  call: (request) => host.remoteCall(request),
});
const status = await remote.start("127.0.0.1");
await Bun.write(
  "/tmp/codebun-remote-fixture.json",
  JSON.stringify({ url: status.url }),
);
console.log(
  "Remote browser fixture ready; URL in /tmp/codebun-remote-fixture.json",
);
const close = async () => {
  remote.stop();
  await host.shutdown();
  await harness.cleanup();
  process.exit(0);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
