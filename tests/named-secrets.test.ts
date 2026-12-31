import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  availableNamedSecrets,
  listNamedSecrets,
  moveNamedSecret,
  readNamedSecretValue,
  saveNamedSecret,
  suggestSecretName,
} from "../src/adapters/mcp/named-secrets";
import { mockSystemSecrets } from "./private-device";

let registryDirectory: string;
const previousRegistry = process.env.CODEBUN_REGISTRY_DIR;

beforeEach(async () => {
  registryDirectory = await mkdtemp(join(tmpdir(), "codebun-named-secrets-"));
  process.env.CODEBUN_REGISTRY_DIR = registryDirectory;
});

afterEach(async () => {
  if (previousRegistry === undefined) delete process.env.CODEBUN_REGISTRY_DIR;
  else process.env.CODEBUN_REGISTRY_DIR = previousRegistry;
  await rm(registryDirectory, { recursive: true, force: true });
});

test("a project sees its own secrets before those of its space and the global ones, and no other project's", async () => {
  using _device = mockSystemSecrets();
  await saveNamedSecret({ name: "TOKEN", scope: "global" }, "global-value");
  await saveNamedSecret({ name: "TOKEN", scope: "space", scopeId: "clients" }, "space-value");
  await saveNamedSecret({ name: "TOKEN", scope: "project", scopeId: "shop" }, "project-value");
  await saveNamedSecret({ name: "OTHER", scope: "project", scopeId: "blog" }, "other-value");
  const offered = await availableNamedSecrets({ projectId: "shop", spaceId: "clients" });
  expect(offered.map(({ name, scope }) => [name, scope])).toEqual([
    ["TOKEN", "project"],
    ["TOKEN", "space"],
    ["TOKEN", "global"],
  ]);
});

test("moving keeps the value and the history and refuses a destination that already holds the name", async () => {
  using device = mockSystemSecrets();
  const project = { name: "TOKEN", scope: "project", scopeId: "shop" } as const;
  const global = { name: "TOKEN", scope: "global" } as const;
  const created = await saveNamedSecret(project, "project-value");
  expect(await moveNamedSecret(project, global)).toBe(true);
  expect(await listNamedSecrets()).toEqual([{ ...global, createdAt: created.createdAt, destinations: [] }]);
  expect(await readNamedSecretValue(global)).toBe("project-value");
  expect(device.credentials.size).toBe(1);
  await saveNamedSecret(project, "newer-value");
  expect(await moveNamedSecret(project, global)).toBe(false);
  expect(await readNamedSecretValue(global)).toBe("project-value");
});

test("a label becomes a name the store accepts", () => {
  expect(suggestSecretName("Autentique | Klinne DEV | validar e instalar")).toBe("AUTENTIQUE_KLINNE_DEV_VALIDAR_E_INSTALAR");
  expect(suggestSecretName("2ª chave de produção")).toBe("CHAVE_DE_PRODUCAO");
  expect(suggestSecretName("…")).toBe("SECRET");
});
