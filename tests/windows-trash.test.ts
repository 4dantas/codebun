import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/adapters/process/process";
import { trashEntry } from "../src/adapters/workspace/trash";

const windowsTest = test.if(process.platform === "win32");
const restoreTimeoutMs = 10_000;
const restorePollMs = 100;

async function restoreFromRecycleBin(marker: string) {
  const restore = `
    $bin = (New-Object -ComObject Shell.Application).NameSpace(10)
    $matches = @($bin.Items() | Where-Object { $_.Name.StartsWith('${marker}') })
    if ($matches.Count -ne 2) { throw 'Expected both test entries in the Recycle Bin' }
    foreach ($entry in $matches) { $entry.InvokeVerb('undelete') }
  `;
  const { code, stderr } = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", restore]);
  expect(code, stderr).toBe(0);
}

windowsTest("Explorer can restore recycled files and directories with literal special characters", async () => {
  const root = await mkdtemp(join(tmpdir(), "codebun-recycle-"));
  const marker = randomUUID();
  const file = join(root, `${marker} ação & [1] ' $.txt`);
  const folder = join(root, `${marker} pasta`);
  const nested = join(folder, "texto.txt");
  try {
    await mkdir(folder);
    await writeFile(file, "one");
    await writeFile(nested, "two");
    await trashEntry(file);
    await trashEntry(folder);
    expect(await Bun.file(file).exists()).toBe(false);
    expect(await Bun.file(nested).exists()).toBe(false);
    await restoreFromRecycleBin(marker);
    const deadline = Date.now() + restoreTimeoutMs;
    while (Date.now() < deadline && !(await Bun.file(file).exists() && await Bun.file(nested).exists()))
      await Bun.sleep(restorePollMs);
    expect(await readFile(file, "utf8")).toBe("one");
    expect(await readFile(nested, "utf8")).toBe("two");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);
