import { expect, test } from "bun:test";
import { join } from "node:path";

test.skipIf(process.platform !== "linux" || !Bun.which("python3"))("Virtual display bootstrap isolates inherited desktop sessions and cleans its own processes", async () => {
  const child = Bun.spawn(["python3", join(import.meta.dir, "virtual-display.test.py")], {
    stdout: "pipe", stderr: "pipe", timeout: 40_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 45_000);
