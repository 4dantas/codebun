import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Codegraph, type CodegraphOptions } from "../src/adapters/codegraph";

const archive = process.env.CODEBUN_TEST_CODEGRAPH_BUNDLE;
const supported = process.platform === "linux" && process.arch === "x64";
(archive && supported ? test : test.skip)(
  "official v1.6.2 bundle: install, sync, schemaless/damaged/partial recovery, foreign diagnostics and MCP",
  async () => {
    const temporary = await mkdtemp(
      join(tmpdir(), "codebun-codegraph-official-"),
    );
    const home = join(temporary, "home");
    const root = join(temporary, "project ' spaced $()");
    await mkdir(home);
    await mkdir(join(root, ".git/hooks"), { recursive: true });
    const hook = "#!/bin/sh\necho own-hook\n";
    await writeFile(join(root, ".git/hooks/post-commit"), hook);
    await writeFile(
      join(root, "sample.ts"),
      "export function answer() { return 42; }\n",
    );
    const body = await readFile(archive!);
    const digest = createHash("sha256").update(body).digest("hex");
    expect(digest).toBe(
      "ef0af416092128fb1ccc723786000b7edf4a6971fe604acd08bf966e4f37b828",
    );
    const preferences = new Map<string, string>();
    const options: CodegraphOptions = {
      dir: join(temporary, "managed"),
      home,
      executable: null,
      releaseUrl: "https://fixture.invalid/latest",
      downloadPrefix: "https://fixture.invalid/download/",
      fetch: (async (url) =>
        String(url).endsWith("/latest")
          ? Response.json({
              tag_name: "v1.6.2",
              assets: [
                {
                  name: "codegraph-linux-x64.tar.gz",
                  size: body.length,
                  digest: `sha256:${digest}`,
                  browser_download_url:
                    "https://fixture.invalid/download/v1.6.2/codegraph-linux-x64.tar.gz",
                },
              ],
            })
          : new Response(new Uint8Array(body))) as typeof fetch,
    };
    const service = new Codegraph(
      {
        preference: (key) => preferences.get(key),
        setPreference: (key, value) => {
          preferences.set(key, value);
        },
      },
      options,
    );
    const client = new Client({
      name: "codebun-codegraph-test",
      version: "1.0.0",
    });
    try {
      expect(await service.install()).toMatchObject({
        state: "ready",
        version: "1.6.2",
        source: "managed",
        enabled: false,
      });
      expect((await service.status(root)).project!.state).toBe("absent");
      expect(await service.initialize(root)).toMatchObject({
        project: { root, state: "ready" },
      });
      expect(await readFile(join(root, ".git/hooks/post-commit"), "utf8")).toBe(
        hook,
      );
      expect(await readdir(join(root, ".git/hooks"))).toEqual(["post-commit"]);
      await writeFile(
        join(root, "sample.ts"),
        "export function answer() { return 84; }\n",
      );
      expect((await service.initialize(root)).project!.state).toBe("ready");
      const dbPath = join(root, ".codegraph/codegraph.db");
      const ownConfig = join(root, ".codegraph/config.json");
      const config = '{"watch":{"enabled":false}}\n';
      await writeFile(ownConfig, config);
      for (const marker of ["partial", "failed", "indexing", "old"]) {
        const db = new Database(dbPath);
        if (marker === "old")
          db.exec("DELETE FROM project_metadata WHERE key='index_state'");
        else
          db.query(
            "UPDATE project_metadata SET value=? WHERE key='index_state'",
          ).run(marker);
        db.close();
        expect((await service.status(root)).project).toMatchObject({
          state: "absent",
          rebuild: true,
        });
        const recovered = await service.initialize(root);
        expect(recovered.project!.state).toBe("ready");
        expect(recovered.project!.error).toBeUndefined();
        expect(recovered.project!.rebuild).toBeUndefined();
        expect(await readFile(ownConfig, "utf8")).toBe(config);
      }
      const damaged = await readFile(dbPath);
      damaged.fill(0x5a, 100, 3100);
      await writeFile(dbPath, damaged);
      expect((await service.status(root)).project).toMatchObject({
        state: "absent",
        rebuild: true,
      });
      expect((await service.initialize(root)).project!.state).toBe("ready");
      expect(await readFile(ownConfig, "utf8")).toBe(config);
      for (const kind of ["empty", "schemaless", "metadata-only", "foreign"]) {
        const brokenRoot = join(temporary, kind);
        const data = join(brokenRoot, ".codegraph");
        const brokenDb = join(data, "codegraph.db");
        await mkdir(data, { recursive: true });
        await writeFile(
          join(brokenRoot, "sample.ts"),
          "export const recovered = 42;\n",
        );
        await writeFile(join(data, "config.json"), config);
        if (kind === "schemaless" || kind === "metadata-only") {
          const db = new Database(brokenDb);
          db.exec(
            "CREATE TABLE user_notes (value TEXT); INSERT INTO user_notes VALUES ('keep me');",
          );
          if (kind === "metadata-only")
            db.exec(
              "CREATE TABLE project_metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL); INSERT INTO project_metadata VALUES ('index_state','complete',0);",
            );
          db.close();
        } else {
          await writeFile(
            brokenDb,
            kind === "empty" ? "" : "not a database\n".repeat(100),
          );
        }
        const original = await readFile(brokenDb);
        expect((await service.status(brokenRoot)).project).toMatchObject(
          kind === "foreign"
            ? { state: "error", error: { code: "root" } }
            : { state: "absent", rebuild: true },
        );
        if (kind !== "foreign") {
          const recovered = await service.initialize(brokenRoot);
          expect(recovered.project!.state).toBe("ready");
          expect(recovered.project!.error).toBeUndefined();
          expect(recovered.project!.rebuild).toBeUndefined();
          expect(await readFile(join(data, "config.json"), "utf8")).toBe(
            config,
          );
          if (kind === "schemaless" || kind === "metadata-only") {
            const db = new Database(brokenDb, { readonly: true });
            try {
              expect(db.query("SELECT value FROM user_notes").get()).toEqual({
                value: "keep me",
              });
            } finally {
              db.close();
            }
          }
          continue;
        }
        const failed = await service.initialize(brokenRoot);
        expect(failed.project).toMatchObject({
          state: "error",
          error: { code: "root" },
        });
        expect(failed.project!.rebuild).toBeUndefined();
        const detail = failed.project!.error!.detail!;
        expect(detail).toContain("not a SQLite database");
        expect(detail).toContain("Preserve it elsewhere");
        expect(detail.length).toBeLessThanOrEqual(300);
        expect(detail).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
        expect(await readFile(brokenDb)).toEqual(original);
        expect(await readFile(join(data, "config.json"), "utf8")).toBe(config);
        const backup = join(data, "rejected.db");
        await rename(brokenDb, backup);
        const recovered = await service.initialize(brokenRoot);
        expect(recovered.project!.state).toBe("ready");
        expect(recovered.project!.error).toBeUndefined();
        expect(recovered.project!.rebuild).toBeUndefined();
        expect(await readFile(backup)).toEqual(original);
        expect(await readFile(join(data, "config.json"), "utf8")).toBe(config);
      }
      expect((await readdir(root)).sort()).toEqual([
        ".codegraph",
        ".git",
        "sample.ts",
      ]);
      const found = await service.detect();
      const server = service.server(found!.executable, root);
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      const transport = new StdioClientTransport({
        command: server.command!,
        args: server.args!,
        cwd: root,
        env: {
          ...env,
          ...server.env,
          HOME: home,
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_STATE_HOME: join(home, ".local/state"),
          CODEGRAPH_NO_DAEMON: "1",
        },
        stderr: "pipe",
      });
      await client.connect(transport);
      const tools = await client.listTools();
      expect(
        tools.tools.some((tool) => tool.name === "codegraph_explore"),
      ).toBe(true);
      const status = await client.callTool({
        name: "codegraph_explore",
        arguments: { query: "answer" },
      });
      expect(status.isError).not.toBe(true);
      expect(JSON.stringify(status)).toContain("sample.ts");
      expect(JSON.stringify(status)).toContain("84");
      expect(await Bun.file(join(home, ".codex/config.toml")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(home, ".claude.json")).exists()).toBe(false);
    } finally {
      await client.close();
      await service.shutdown();
      await rm(temporary, { recursive: true, force: true });
    }
  },
  60_000,
);
