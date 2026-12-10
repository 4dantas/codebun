import { expect, test } from "bun:test";
import { RpcProcess } from "../src/adapters/engines/rpc";

test("RPC close waits for the child even after a connection error", async () => {
  const rpc = new RpcProcess(process.execPath, [
    "-e",
    'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
  ], process.cwd());
  try {
    rpc.process.emit("error", new Error("Connection failed"));
    const closing = rpc.close();
    expect(rpc.close()).toBe(closing);
    await closing;
    expect(rpc.process.exitCode).toBe(0);
  } finally {
    await rpc.close();
  }
});

test("RPC close takes the child's own children with it, not just the child", async () => {
  const agent = `
    const helper = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "helper", params: { pid: helper.pid } }));
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `;
  const rpc = new RpcProcess(process.execPath, ["-e", agent], process.cwd());
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  let helper = 0;
  try {
    helper = await new Promise<number>((resolve) => rpc.once("notification", (_method, params) => resolve(params.pid)));
    expect(alive(helper)).toBe(true);
    await rpc.close();
    for (let i = 0; i < 50 && alive(helper); i++) await Bun.sleep(20);
    expect(alive(helper)).toBe(false);
  } finally {
    if (helper && alive(helper)) process.kill(helper, "SIGKILL");
    await rpc.close();
  }
});

test("RPC close long after the child exited signals no group: its id may be someone else's by then", async () => {
  const rpc = new RpcProcess(process.execPath, ["-e", "process.exit(0)"], process.cwd());
  await new Promise((resolve) => rpc.once("closed", resolve));
  await Bun.sleep(100);
  const groups: number[] = [];
  const kill = process.kill;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid < 0) groups.push(pid);
    return kill.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    await rpc.close();
    await rpc.close();
  } finally {
    process.kill = kill;
  }
  expect(groups).toEqual([]);
});

test("a CodeBun that exits without closing its agents takes their groups along", async () => {
  const host = `
    const { RpcProcess } = await import(${JSON.stringify(`${process.cwd()}/src/adapters/engines/rpc.ts`)});
    const agent = \`
      const helper = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "helper", params: { pid: helper.pid } }));
      setTimeout(() => {}, 60000);
    \`;
    const rpc = new RpcProcess(process.execPath, ["-e", agent], process.cwd());
    rpc.once("notification", (_method, params) => { console.log(params.pid); process.exit(0); });
  `;
  const child = Bun.spawn([process.execPath, "-e", host], { stdout: "pipe", stderr: "ignore" });
  const helper = Number((await new Response(child.stdout).text()).trim());
  await child.exited;
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  for (let i = 0; i < 50 && alive(helper); i++) await Bun.sleep(20);
  try {
    expect(helper).toBeGreaterThan(0);
    expect(alive(helper)).toBe(false);
  } finally {
    if (helper > 0 && alive(helper)) process.kill(helper, "SIGKILL");
  }
});

test("RPC error keeps the agent's reason from the error data", async () => {
  const agent = `
    process.stdin.on("data", (chunk) => {
      const request = JSON.parse(String(chunk).trim());
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Invalid params", data: "Permission Denied: Grok Build isn't available for this account yet." } }));
    });
  `;
  const rpc = new RpcProcess(process.execPath, ["-e", agent], process.cwd());
  try {
    const failure = await rpc.request("session/prompt", {}).catch((error) => error);
    expect(failure.message).toBe("Invalid params: Permission Denied: Grok Build isn't available for this account yet.");
    expect(failure.code).toBe(-32602);
  } finally {
    await rpc.close();
  }
});
