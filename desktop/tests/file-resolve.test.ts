import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { basename, join } from "node:path";
import { matchInList, resolveWorkspaceFilePath } from "../src/host/workspace/file-resolve";

const createdDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("matchInList", () => {
  test("prefers exact path over folded exact and suffix, without a 50-item cap", () => {
    const many = Array.from({ length: 65 }, (_, index) => `pkg-${String(index).padStart(2, "0")}/index.ts`);
    many.push("apps/web/INDEX.ts", "packages/core/docs/Spec.md");

    expect(matchInList("./pkg-64/index.ts", many)).toBe("pkg-64/index.ts");
    expect(matchInList("apps/web/index.ts", many)).toBe("apps/web/INDEX.ts");
    expect(matchInList("docs/spec.md", many)).toBe("packages/core/docs/Spec.md");
  });
});

describe("resolveWorkspaceFilePath", () => {
  test("opens Codex's generated images without following symlinks out of their directory", async () => {
    const codexDirectory = await makeTempDir("codebun-codex-images-");
    const generatedDirectory = join(codexDirectory, "generated_images", "thread");
    const image = join(generatedDirectory, "preview.png");
    const outside = join(codexDirectory, "outside.png");
    const escape = join(generatedDirectory, "escape.png");
    const previousCodexDirectory = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexDirectory;
    try {
      await mkdir(generatedDirectory, { recursive: true });
      await writeFile(image, "preview");
      await writeFile(outside, "outside");
      await symlink(outside, escape);
      const locate = (path: string) => resolveWorkspaceFilePath({ path, folders: [] });
      expect(await locate(image)).toEqual({ path: image, directory: false });
      expect(await locate(outside)).toBeNull();
      expect(await locate(escape)).toBeNull();
    } finally {
      if (previousCodexDirectory === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexDirectory;
    }
  });

  test("resolves directory-scoped relative paths and falls back to workspace root when scope differs", async () => {
    const root = await makeTempDir("codebun-resolve-scope-");
    await mkdir(join(root, "src/cart"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "src/cart/helper.ts"), "export const h = 1;\n");
    await writeFile(join(root, "docs/architecture.md"), "# Arch\n");

    const folders = [{ id: "root", path: root }];

    expect(
      await resolveWorkspaceFilePath({
        path: "./helper.ts",
        directory: join(root, "src/cart"),
        folders,
      }),
    ).toEqual({ path: join(root, "src/cart/helper.ts"), directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: "docs/architecture.md",
        directory: join(root, "src/cart"),
        folders,
      }),
    ).toEqual({ path: join(root, "docs/architecture.md"), directory: false });
  });

  test("remaps removed delegate worktree paths using task rootId in multi-root workspaces", async () => {
    const rootA = await makeTempDir("codebun-root-a-");
    const rootB = await makeTempDir("codebun-root-b-");
    await mkdir(join(rootA, "src"), { recursive: true });
    await mkdir(join(rootB, "src"), { recursive: true });
    await writeFile(join(rootA, "src/shared.ts"), "// A\n");
    await writeFile(join(rootB, "src/shared.ts"), "// B\n");

    const worktree = join(tmpdir(), "deleted-codebun-worktree-123");
    const resolved = await resolveWorkspaceFilePath({
      path: join(worktree, "packages/app/src/shared.ts"),
      folders: [
        { id: "a", path: rootA },
        { id: "b", path: rootB },
      ],
      activeRootId: "a",
      worktrees: [{ worktree, executionRoot: join(worktree, "packages/app"), rootId: "b" }],
    });

    expect(resolved).toEqual({ path: join(rootB, "src/shared.ts"), directory: false });
  });

  test("refreshes stale file list cache and finds gitignored files via bounded BFS", async () => {
    const root = await makeTempDir("codebun-bfs-");
    await mkdir(join(root, ".agent/notes"), { recursive: true });
    await mkdir(join(root, "src/generated"), { recursive: true });
    const freshFile = join(root, "src/generated/new-doc.md");
    const ignoredFile = join(root, ".agent/notes/session-summary.md");
    await writeFile(freshFile, "# Fresh\n");
    await writeFile(ignoredFile, "# Ignored\n");

    let listCalls = 0;
    const listFiles = async (_root: string, fresh?: boolean) => {
      listCalls++;
      return fresh ? ["src/generated/new-doc.md"] : [];
    };

    expect(
      await resolveWorkspaceFilePath({
        path: "new-doc.md",
        folders: [{ id: "root", path: root }],
        listFiles,
      }),
    ).toEqual({ path: freshFile, directory: false });
    expect(listCalls).toBe(2);

    expect(
      await resolveWorkspaceFilePath({
        path: "notes/session-summary.md",
        folders: [{ id: "root", path: root }],
        listFiles: async () => [],
      }),
    ).toEqual({ path: ignoredFile, directory: false });
  });

  test("permits granted outside files while rejecting ungranted outside paths", async () => {
    const root = await makeTempDir("codebun-ws-");
    const outsideDir = await makeTempDir("codebun-outside-");
    const grantedFile = join(outsideDir, "attached-spec.md");
    const blockedFile = join(outsideDir, "secret.txt");
    await writeFile(grantedFile, "# Spec\n");
    await writeFile(blockedFile, "secret\n");

    const grants = new Set([grantedFile]);
    const folders = [{ id: "root", path: root }];

    expect(
      await resolveWorkspaceFilePath({
        path: grantedFile,
        folders,
        grants,
      }),
    ).toEqual({ path: grantedFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: "attached-spec.md",
        folders,
        grants,
      }),
    ).toEqual({ path: grantedFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: blockedFile,
        folders,
        grants,
      }),
    ).toBeNull();

    expect(
      await resolveWorkspaceFilePath({
        path: "../" + blockedFile.split("/").slice(-2).join("/"),
        folders,
        grants,
      }),
    ).toBeNull();
  });

  test("resolves linked folders inside the workspace while limiting listing to its roots", async () => {
    const root = await makeTempDir("codebun-preview-root-");
    const outside = await makeTempDir("codebun-preview-outside-");
    const build = join(root, "desktop/build/stable-linux-x64");
    await mkdir(build, { recursive: true });
    await symlink(outside, join(root, "external"));
    const folders = [{ id: "root", path: root }];
    expect(await resolveWorkspaceFilePath({ path: build, folders })).toEqual({ path: build, directory: true });
    expect(await resolveWorkspaceFilePath({ path: "desktop/build/stable-linux-x64/", folders })).toEqual({ path: build, directory: true });
    expect(await resolveWorkspaceFilePath({ path: outside, folders, grants: new Set([outside]) })).toBeNull();
    expect(await resolveWorkspaceFilePath({ path: join(root, "external"), folders })).toBeNull();
  });

  test("remaps historical CodeBun worktrees, workspace-prefixed paths, git diff prefixes, file URLs, and deep files", async () => {
    const root = await makeTempDir("codebun-project-");
    const worktreesDir = await makeTempDir("codebun-state-wt-");
    const deepDir = join(root, "a/b/c/d/e/f/g");
    await mkdir(deepDir, { recursive: true });
    const deepFile = join(deepDir, "deep-target.ts");
    await writeFile(deepFile, "export const ok = true;\n");
    const folders = [{ id: "root", path: root }];

    expect(
      await resolveWorkspaceFilePath({
        path: join(worktreesDir, "old-task-uuid", "a/b/c/d/e/f/g/deep-target.ts"),
        folders,
        worktreesDir,
      }),
    ).toEqual({ path: deepFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: join(root, ".codebun-worktrees/some-id/a/b/c/d/e/f/g/deep-target.ts"),
        folders,
      }),
    ).toEqual({ path: deepFile, directory: false });

    const rootName = basename(root);
    expect(
      await resolveWorkspaceFilePath({
        path: `${rootName}/a/b/c/d/e/f/g/deep-target.ts`,
        folders,
      }),
    ).toEqual({ path: deepFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: "b/a/b/c/d/e/f/g/deep-target.ts",
        folders,
      }),
    ).toEqual({ path: deepFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: pathToFileURL(deepFile).href,
        folders,
      }),
    ).toEqual({ path: deepFile, directory: false });

    expect(
      await resolveWorkspaceFilePath({
        path: "deep-target.ts",
        folders,
        listFiles: async () => [],
      }),
    ).toEqual({ path: deepFile, directory: false });
  });
});
