import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNamedSecretValue } from "../../src/adapters/mcp/named-secrets";
import { mockSystemSecrets } from "../../tests/private-device";
import { secretCommands } from "../src/host/commands/secret-commands";
import type { HostCommandsContext } from "../src/host/ports/host-command-context";
import type { DesktopSession } from "../src/host/ports/session-port";

let registryDirectory: string;
const previousRegistry = process.env.CODEBUN_REGISTRY_DIR;

beforeEach(async () => {
  registryDirectory = await mkdtemp(join(tmpdir(), "codebun-secret-commands-"));
  process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
});

afterEach(async () => {
  if (previousRegistry === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
  else process.env.CODEBUN_REGISTRY_DIR = previousRegistry;
  await rm(registryDirectory, { recursive: true, force: true });
});

const commands = secretCommands({
  locale: "en",
  core: { store: { preference: () => undefined } },
} as unknown as HostCommandsContext<DesktopSession>);
const globalToken = { name: "TOKEN", scope: "global" } as const;
const spaceToken = { name: "TOKEN", scope: "space", scopeId: "default" } as const;

test("adding a secret refuses a taken name, an unknown place and an invalid name", async () => {
  using _device = mockSystemSecrets();
  const { secrets } = await commands.savedSecretAdd({ ...globalToken, secret: "first" });
  expect(secrets).toMatchObject([globalToken]);
  await expect(commands.savedSecretAdd({ ...globalToken, secret: "second" })).rejects.toThrow("already exists");
  await expect(commands.savedSecretAdd({ ...spaceToken, scopeId: "gone", secret: "value" })).rejects.toThrow();
  await expect(commands.savedSecretAdd({ ...globalToken, name: "lower", secret: "value" })).rejects.toThrow();
  expect(await readNamedSecretValue(globalToken)).toBe("first");
});

test("one edit changes the value, the place or both and never overwrites another secret", async () => {
  using device = mockSystemSecrets();
  await commands.savedSecretAdd({ ...globalToken, secret: "first" });
  await commands.savedSecretEdit({ ...globalToken, destination: { scope: "global" }, secret: "second" });
  expect(await readNamedSecretValue(globalToken)).toBe("second");
  await commands.savedSecretEdit({ ...globalToken, destination: { scope: "space", scopeId: "default" } });
  expect(await readNamedSecretValue(spaceToken)).toBe("second");
  await commands.savedSecretEdit({ ...spaceToken, destination: { scope: "global" }, secret: "third" });
  expect([...device.credentials.values()]).toEqual(["third"]);
  await commands.savedSecretAdd({ ...spaceToken, secret: "other" });
  await expect(
    commands.savedSecretEdit({ ...spaceToken, destination: { scope: "global" }, secret: "fourth" }),
  ).rejects.toThrow("already exists");
  expect(await readNamedSecretValue(globalToken)).toBe("third");
});
