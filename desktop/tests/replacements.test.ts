import { afterEach, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Replacements } from "../src/host/workspace/replacements";
import { searchText } from "../src/host/workspace/search";

const folders: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codebun-replacements-"));
  folders.push(root);
  await writeFile(join(root, "one.ts"), "total Total total\n".repeat(70));
  await writeFile(join(root, "two.ts"), "total outside\n");
  return { root, service: new Replacements() };
}
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("preview counts all occurrences only in explicit files, applies and undoes exact bytes", async () => {
  const { root, service } = await fixture();
  const before = await readFile(join(root, "one.ts"), "utf8");
  await chmod(join(root, "one.ts"), 0o755);
  const plan = await service.preview(root, { query: "total", replacement: "$&new", paths: ["one.ts", "one.ts"] });
  expect(plan.replaced).toBe(210);
  expect(plan.files).toHaveLength(1);
  expect(await readFile(join(root, "one.ts"), "utf8")).toBe(before);
  const receipt = await service.apply(root, plan.id);
  expect(receipt.paths).toEqual(["one.ts"]);
  expect(await readFile(join(root, "one.ts"), "utf8")).toBe(
    "$&new $&new $&new\n".repeat(70),
  );
  expect((await stat(join(root, "one.ts"))).mode & 0o777).toBe(0o755);
  expect(await readFile(join(root, "two.ts"), "utf8")).toBe("total outside\n");
  expect(await service.latest(root)).toEqual(receipt);
  await service.apply(root, plan.id, true);
  expect(await readFile(join(root, "one.ts"), "utf8")).toBe(before);
  expect(await service.latest(root)).toBeUndefined();
  expect((await readdir(root)).sort()).toEqual(["one.ts", "two.ts"]);
});

test("changed file rejects the entire plan before writing, undo preserves later edits", async () => {
  const { root, service } = await fixture();
  const plan = await service.preview(root, { query: "total", replacement: "sum", paths: ["one.ts", "two.ts"] });
  await writeFile(join(root, "two.ts"), "external edit");
  await expect(service.apply(root, plan.id)).rejects.toThrow("changed");
  expect(await readFile(join(root, "one.ts"), "utf8")).toBe(
    plan.files[0]!.before,
  );
  const next = await service.preview(root, { query: "total", replacement: "sum", paths: ["one.ts"] });
  await service.apply(root, next.id);
  await writeFile(join(root, "one.ts"), "later edit");
  await expect(service.apply(root, next.id, true)).rejects.toThrow(
    "Nothing was undone: one.ts changed after the replacement",
  );
  expect(await readFile(join(root, "one.ts"), "utf8")).toBe("later edit");
  expect(await service.latest(root)).toBeUndefined();
  await expect(service.apply(root, next.id, true)).rejects.toThrow(
    "no longer available",
  );
  expect((await readdir(root)).sort()).toEqual(["one.ts", "two.ts"]);
});

test("one file named three ways is counted and applied once", async () => {
  const { root, service } = await fixture();
  await mkdir(join(root, "d"));
  await writeFile(join(root, "d", "a.ts"), "total\n");
  const plan = await service.preview(root, { query: "total", replacement: "sum", paths: ["d/a.ts", "d//a.ts", "./d/a.ts"] });
  expect(plan.files.map((file) => file.path)).toEqual([join("d", "a.ts")]);
  expect(plan.replaced).toBe(1);
  await service.apply(root, plan.id);
  expect(await readFile(join(root, "d", "a.ts"), "utf8")).toBe("sum\n");
});

test("a file that grew past the limit after the preview is not read whole nor overwritten", async () => {
  const { root, service } = await fixture();
  const plan = await service.preview(root, { query: "total", replacement: "sum", paths: ["two.ts"] });
  await appendFile(join(root, "two.ts"), Buffer.alloc(3_000_000, 0x61));
  await expect(service.apply(root, plan.id)).rejects.toThrow(
    "two.ts changed since the preview",
  );
  expect((await stat(join(root, "two.ts"))).size).toBe(14 + 3_000_000);
});

test("rejects paths outside the project, symlinks, root switching and duplicate apply", async () => {
  const { root, service } = await fixture();
  const other = await fixture();
  await symlink(join(root, "one.ts"), join(root, "link.ts"));
  for (const name of ["../one.ts", join(root, "one.ts"), "link.ts"])
    await expect(service.preview(root, { query: "total", replacement: "sum", paths: [name] })).rejects.toThrow(
      "outside",
    );
  const plan = await service.preview(root, { query: "Total", replacement: "sum", paths: ["one.ts"] });
  expect(plan.replaced).toBe(70);
  await expect(service.apply(other.root, plan.id)).rejects.toThrow(
    "no longer available",
  );
  const outcomes = await Promise.allSettled([
    service.apply(root, plan.id),
    service.apply(root, plan.id),
  ]);
  expect(
    outcomes.filter((outcome) => outcome.status === "fulfilled"),
  ).toHaveLength(1);
  await expect(service.apply(root, plan.id)).rejects.toThrow(
    "no longer available",
  );
});

test("search errors do not masquerade as no matches", async () => {
  const { root } = await fixture();
  await expect(searchText(join(root, "missing"), "total")).rejects.toThrow();
  await expect(searchText(root, "total", { only: [] })).rejects.toThrow(
    "Could not search",
  );
  expect(await searchText(root, "not-present")).toEqual([]);
});

test("replacement and undo preserve Latin-1, BOM and line endings", async () => {
  const { root, service } = await fixture();
  const path = join(root, "one.ts");
  const original = Buffer.from("total ç", "latin1");
  await writeFile(path, original);
  await expect(
    service.preview(root, { query: "total", replacement: "somma 😀", paths: ["one.ts"] }),
  ).rejects.toThrow("Latin-1");
  expect(await readFile(path)).toEqual(original);
  const latinPlan = await service.preview(root, { query: "total ç", replacement: "sum", paths: ["one.ts"] });
  await service.apply(root, latinPlan.id);
  expect(await readFile(path)).toEqual(Buffer.from("sum"));
  await service.apply(root, latinPlan.id, true);
  expect(await readFile(path)).toEqual(original);
  await writeFile(path, "\uFEFFtotal\r\n");
  const plan = await service.preview(root, { query: "total", replacement: "sum", paths: ["one.ts"] });
  await service.apply(root, plan.id);
  expect(await readFile(path, "utf8")).toBe("\uFEFFsum\r\n");
  await service.apply(root, plan.id, true);
  expect(await readFile(path, "utf8")).toBe("\uFEFFtotal\r\n");
});

test("a regular expression replaces line by line with its groups, applies and undoes", async () => {
  const { root, service } = await fixture();
  const path = join(root, "two.ts");
  const before = "let a = 1;\r\nlet bb = 22;\r\n";
  await writeFile(path, before);
  const plan = await service.preview(root, { query: "^let (\\w+) = (?<value>\\d+);$", replacement: "$<value>:$1 $$", paths: ["two.ts"], options: { regex: true } });
  expect(plan.replaced).toBe(2);
  await service.apply(root, plan.id);
  expect(await readFile(path, "utf8")).toBe("1:a $\r\n22:bb $\r\n");
  await service.apply(root, plan.id, true);
  expect(await readFile(path, "utf8")).toBe(before);
  expect(
    (await service.preview(root, { query: ";\\s+let", replacement: "x", paths: ["two.ts"], options: { regex: true } }))
      .replaced,
  ).toBe(0);
  expect(
    (await service.preview(root, { query: "^(?=.*)", replacement: "> ", paths: ["two.ts"], options: { regex: true } }))
      .replaced,
  ).toBe(2);
  await expect(
    service.preview(root, { query: "(let", replacement: "x", paths: ["two.ts"], options: { regex: true } }),
  ).rejects.toThrow(/regular expression/i);
  expect((await service.preview(root, { query: "LET", replacement: "x", paths: ["two.ts"] })).replaced).toBe(
    0,
  );
  expect(
    (await service.preview(root, { query: "let", replacement: "$1", paths: ["two.ts"], options: { matchCase: true } }))
      .files[0]!.after,
  ).toStartWith("$1 a");
});
