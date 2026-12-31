import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { channelFrameKinds as kinds } from "../src/contracts/autopilot-channel";
import { createImportArchive } from "../src/host/autopilot/vm/archive";
import { ChannelStream } from "../src/host/autopilot/vm/channel-stream";
import { encodeCredit, encodeFrame, FrameDecoder, type ChannelFrame } from "../src/host/autopilot/vm/frames";
import { isCodeBunPeerPort, parseProcessStart, removeAbandonedContainers } from "../src/host/autopilot/vm/linux-host";
import { AutopilotNetworkPolicy, isPublicAddress, resolveHostAddresses } from "../src/host/autopilot/vm/network-policy";
import { createLocalPodman, createContainerName, type VmProcess } from "../src/host/autopilot/vm/podman";
import { AutopilotTcp, connectTcp } from "../src/host/autopilot/vm/tcp";
import { AutopilotVm } from "../src/host/autopilot/vm/session";

const signal = new AbortController().signal;
const controlFrame = (message: unknown) => encodeFrame({
  kind: kinds.control,
  stream: 0,
  payload: new TextEncoder().encode(JSON.stringify(message)),
});

function readOutgoingControl(frame: ChannelFrame) {
  return JSON.parse(Buffer.from(frame.payload).toString());
}

function successfulCommand(stdout = "") {
  return { code: 0, stdout: Buffer.from(stdout), stderr: "", timedOut: false, truncated: false };
}

test("allows only the selected loopback ports and rechecks dynamically reserved CodeBun ports", async () => {
  const reserved = new Set([8765]);
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => false,
    isCodeBunPort: (port) => reserved.has(port),
  });
  const target = { target: "tcp" as const, host: "localhost", port: 3000 };
  expect(await policy.findAddresses(target, signal)).toEqual([]);
  await policy.allowPage("http://localhost:3000/path");
  expect(await policy.findAddresses(target, signal)).toEqual([
    { address: "127.0.0.1", family: 4, port: 3000 },
    { address: "::1", family: 6, port: 3000 },
  ]);
  expect(await policy.findAddresses({ ...target, host: "127.0.0.2" }, signal)).toEqual([]);
  expect(await policy.findAddresses({ ...target, host: "::ffff:127.0.0.1" }, signal)).toEqual([]);
  expect(await policy.findAddresses({ ...target, host: "8.8.8.8", port: 443 }, signal)).toEqual([]);
  await expect(policy.allowPage("https://localhost:8765")).rejects.toThrow("reserved");
  reserved.add(3000);
  expect(await policy.findAddresses(target, signal)).toEqual([]);
});

test("uses verified DNS IPs and denies even mixed public and private results", async () => {
  const requests: string[] = [];
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => true,
    isCodeBunPort: () => false,
    isHostAddress: (address) => address === "9.9.9.9",
    lookupNat64: async () => [],
    resolveAddresses: async (host) => {
      requests.push(host);
      switch (host) {
        case "mixed.example": return ["8.8.8.8", "10.20.30.40"];
        case "mapped.example": return ["::ffff:8.8.8.8"];
        case "local-interface.example": return ["9.9.9.9"];
        default: return ["2606:4700::1111", "8.8.8.8"];
      }
    },
  });
  const target = { target: "tcp" as const, host: "PUBLIC.example.", port: 8443 };
  expect(await policy.findAddresses(target, signal)).toEqual([
    { address: "2606:4700::1111", family: 6, port: 8443 },
    { address: "8.8.8.8", family: 4, port: 8443 },
  ]);
  for (const host of ["mixed.example", "mapped.example", "local-interface.example", "metadata.google.internal"])
    expect(await policy.findAddresses({ ...target, host }, signal)).toEqual([]);
  expect(await policy.findAddresses({ ...target, port: 22 }, signal)).toEqual([]);
  expect(requests).toEqual(["public.example", "mixed.example", "mapped.example", "local-interface.example"]);
});

test("denies special IPv4 and IPv6 ranges even when addresses are embedded or scoped", () => {
  for (const address of [
    "10.0.0.1", "100.100.100.200", "169.254.169.254", "168.63.129.16", "192.168.1.1", "239.0.0.1",
    "fe80::1%lo", "fd00:ec2::254", "::ffff:0808:0808", "::8.8.8.8", "64:ff9b::808:808",
    "64:ff9b:1::808:808", "2002:7f00:1::1", "2001:db8::1", "ff02::1",
  ]) expect(isPublicAddress(address)).toBeFalse();
  expect(isPublicAddress("1.1.1.1")).toBeTrue();
  expect(isPublicAddress("2606:4700::1111")).toBeTrue();
});

type FakeFrameListener = (frame: ChannelFrame, respond: (frame: ChannelFrame) => void) => void;

type FakeVmOptions = {
  doesPodmanHang?: boolean;
  hasProfile?: boolean;
  isBooting?: boolean;
  repliesToShutdown?: boolean;
  receiveFrame?: FakeFrameListener;
  reportCommand?: (parameters: string[]) => ReturnType<typeof successfulCommand> | undefined;
};

function createFakeVm(options: FakeVmOptions = {}) {
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  const frames: ChannelFrame[] = [];
  const commands: string[][] = [];
  const killedProcesses: number[] = [];
  const exit = Promise.withResolvers<number>();
  const process: VmProcess = {
    pid: 4321,
    stdout: new ReadableStream({ start: (controller) => { stdout = controller; } }),
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    exited: exit.promise,
    stdin: {
      write(payload) {
        new FrameDecoder().receive(payload, (frame) => {
          frames.push(frame);
          options.receiveFrame?.(frame, (response) => stdout.enqueue(encodeFrame(response)));
          if (frame.kind !== kinds.control) return;
          const command = readOutgoingControl(frame);
          if (command.command === "watch" || command.command === "shutdown" && options.repliesToShutdown !== false)
            stdout.enqueue(controlFrame({ id: command.id, result: null }));
          if (command.command === "screenshot")
            stdout.enqueue(controlFrame({ id: command.id, result: { jpeg: "YWJj", width: 1200, height: 800 } }));
        });
        return payload.length;
      },
      flush: () => 0,
      end: () => 0,
    },
  };
  const podman = createLocalPodman("podman", async (parameters) => {
    commands.push(parameters);
    if (options.doesPodmanHang) return new Promise(() => undefined);
    if (parameters[2] === "kill") exit.resolve(137);
    const report = options.reportCommand?.(parameters);
    if (report) return report;
    return parameters[2] === "container" && parameters[3] === "exists"
      ? { ...successfulCommand(), code: 1 }
      : successfulCommand();
  }, () => process);
  const vm = new AutopilotVm({
    podman,
    killProcess: (pid) => { killedProcesses.push(pid); exit.resolve(137); },
    network: { allowsInternet: () => false, isCodeBunPort: () => false },
  }, {
    name: createContainerName(), owner: "1234:boot:1", image: "image", memoryLimitMiB: 2048, launchArguments: [],
    profileVolume: options.hasProfile ? "codebun-autopilot-profile-fixture" : undefined,
    runtime: { executable: "krun", kind: "systemKrun" },
  }, signal);
  if (!options.isBooting) stdout.enqueue(controlFrame({ event: "ready", version: 1 }));
  return { vm, frames, commands, stdout, exit, killedProcesses };
}

test("dispatches helper replies and stops without shutdown for a VM without a profile", async () => {
  const { vm, frames, commands } = createFakeVm();
  await vm.waitForReady();
  const events: unknown[] = [];
  const helper = vm.openHelper((event) => events.push(event));
  expect(await helper.request({ command: "screenshot", screen: 0 }))
    .toEqual({ jpeg: "YWJj", width: 1200, height: 800 });
  const stopping = vm.stop();
  expect(vm.stop()).toBe(stopping);
  await stopping;
  expect(vm.ended.aborted).toBeTrue();
  expect(events).toEqual([{ event: "closed" }]);
  expect(frames.map(readOutgoingControl).map(({ command }) => command))
    .toEqual(["screenshot"]);
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
  await vm.stop();
  expect(commands).toHaveLength(3);
});

test("malformed guest messages kill the VM and reject pending helper replies", async () => {
  const { vm, stdout, frames, commands } = createFakeVm({ hasProfile: true });
  await vm.waitForReady();
  const helper = vm.openHelper(() => undefined);
  const awaiting = helper.request({ command: "point", x: 1, y: 1 });
  stdout.enqueue(controlFrame({ id: 900, result: null }));
  await expect(awaiting).rejects.toThrow("Unexpected Autopiloto reply ID");
  await vm.stop();
  expect(vm.ended.aborted).toBeTrue();
  expect(frames.map(readOutgoingControl).some(({ command }) => command === "shutdown")).toBeFalse();
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
});

test("cleaning leftovers compares PID and start time and removes only owned container IDs", async () => {
  const identifiers = ["a", "b", "c", "d", "e"].map((prefix) => prefix.repeat(64));
  const containers = [
    `${identifiers[0]} ${createContainerName()} 101:boot:1`,
    `${identifiers[1]} ${createContainerName()} 102:boot:2`,
    `${identifiers[2]} ${createContainerName()} 103:boot:3`,
    `${identifiers[3]} somebody-elses-container 104:boot:4`,
    `${identifiers[4]} ${createContainerName()} 105:boot:5`,
  ].join("\n");
  const removed: string[] = [];
  const podman = createLocalPodman("podman", async (parameters) => {
    if (parameters.includes("ps")) return successfulCommand(containers);
    removed.push(parameters.at(-1)!);
    return successfulCommand();
  }, () => { throw new Error("Unexpected spawn"); });
  await removeAbandonedContainers(podman, async (pid) => {
    if (pid === 101) return "boot:1";
    if (pid === 102) return "boot:9";
    if (pid === 105) throw new Error("Unreadable process owner");
  });
  expect(removed).toEqual([identifiers[1], identifiers[2]]);
  const otherFields = Array(18).fill("0").join(" ");
  expect(parseProcessStart(`123 (name with ) punctuation) R ${otherFields} 9876 0`)).toBe("9876");
});

test("in-memory USTAR has byte-sized names, checksum, padding and rejects escapes", () => {
  const path = `${"é".repeat(55)}/arquivo.txt`;
  const archive = createImportArchive({ [path]: "YWJj" });
  expect(archive.length).toBe(2048);
  expect(archive.toString("utf8", 0, 11)).toBe("arquivo.txt");
  expect(archive.toString("utf8", 345, 455)).toBe("é".repeat(55));
  expect(archive.toString("utf8", 512, 515)).toBe("abc");
  const expected = archive.subarray(0, 512).reduce((sum, byte, index) =>
    sum + (index >= 148 && index < 156 ? 32 : byte), 0);
  expect(parseInt(archive.toString("ascii", 148, 154), 8)).toBe(expected);
  expect(() => createImportArchive({ "../outside": "YWJj" })).toThrow("import path");
  expect(() => createImportArchive({ file: "d* a" })).toThrow("import file");
  const longPath = `${"a".repeat(110)}.txt`;
  const extended = createImportArchive({ [longPath]: "YWJj" });
  expect(extended[156]).toBe("x".charCodeAt(0));
  expect(extended.toString("utf8", 512, 512 + Buffer.byteLength(longPath) + 10)).toContain(` path=${longPath}\n`);
});

test("an unexpected process exit signals ended and removes the container", async () => {
  const { vm, exit, commands } = createFakeVm();
  await vm.waitForReady();
  const ended = Promise.withResolvers<void>();
  vm.ended.addEventListener("abort", () => ended.resolve(), { once: true });
  exit.resolve(137);
  await ended.promise;
  expect(vm.ended.aborted).toBeTrue();
  await vm.stop();
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
});

test("stop has a deadline even when Podman kill and remove never return", async () => {
  const { vm, killedProcesses, commands } = createFakeVm({ doesPodmanHang: true });
  await vm.waitForReady();
  await expect(vm.stop()).rejects.toThrow("Podman rm did not exit");
  expect(vm.ended.aborted).toBeTrue();
  expect(killedProcesses).toEqual([4321]);
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
}, 10_000);

test("TCP uses the resolved address, forwards both directions and preserves a half-close", async () => {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.once("data", (chunk) => {
      socket.end(Buffer.from(`response:${chunk}`));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server address");
    if (process.platform === "linux") expect(await isCodeBunPeerPort(address.port)).toBeFalse();
    const policy = new AutopilotNetworkPolicy({
      allowsInternet: () => true,
      isCodeBunPort: () => false,
      isHostAddress: () => false,
      resolveAddresses: async () => ["8.8.8.8"],
    });
    const connected: string[] = [];
    const tcp = new AutopilotTcp(policy, async (target, cancellation) => {
      connected.push(`${target.address}:${target.port}`);
      return connectTcp({ address: "127.0.0.1", family: 4, port: address.port }, cancellation);
    });
    const responses: string[] = [];
    const stream = new ChannelStream(1, {
      sendFrame: async (frame) => {
        if (frame.kind === kinds.opened) {
          stream.receiveFrame({ kind: kinds.data, stream: 1, payload: Buffer.from("request") });
          stream.receiveFrame({ kind: kinds.end, stream: 1, payload: new Uint8Array() });
        }
        if (frame.kind === kinds.data) responses.push(Buffer.from(frame.payload).toString());
        if (frame.kind === kinds.end) responses.push("end");
      },
      removeStream: () => undefined,
    });
    await tcp.openTcp(stream, { target: "tcp", host: "service.example", port: 443 });
    expect(connected).toEqual(["8.8.8.8:443"]);
    expect(responses).toEqual(["response:request", "end"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("keeps sending what the guest uploads after the server finishes its side", async () => {
  const uploaded = Promise.withResolvers<string>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.end("early");
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => uploaded.resolve(text));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const policy = new AutopilotNetworkPolicy({ allowsInternet: () => true, isCodeBunPort: () => false, isHostAddress: () => false, resolveAddresses: async () => ["8.8.8.8"] });
    const tcp = new AutopilotTcp(policy, (_target, cancellation) => connectTcp({ address: "127.0.0.1", family: 4, port }, cancellation));
    const stream = new ChannelStream(1, {
      sendFrame: async (frame) => {
        if (frame.kind !== kinds.end) return;
        setTimeout(() => {
          stream.receiveFrame({ kind: kinds.data, stream: 1, payload: Buffer.from("late upload") });
          stream.receiveFrame({ kind: kinds.end, stream: 1, payload: new Uint8Array() });
        }, 20);
      },
      removeStream: () => undefined,
    });
    await tcp.openTcp(stream, { target: "tcp", host: "service.example", port: 443 });
    expect(await uploaded.promise).toBe("late upload");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("limits concurrent TCP requests to 128 including in-flight DNS", async () => {
  const waiting: ChannelStream[] = [];
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => true,
    isCodeBunPort: () => false,
    resolveAddresses: async (_host, cancellation) => new Promise<string[]>((_, reject) => {
      cancellation.addEventListener("abort", () => reject(cancellation.reason), { once: true });
    }),
  });
  const tcp = new AutopilotTcp(policy, async () => { throw new Error("Unexpected TCP connection"); });
  const target = { target: "tcp" as const, host: "held.example", port: 443 };
  const pending = Array.from({ length: 128 }, (_, index) => {
    const stream = new ChannelStream(index * 2 + 1, { sendFrame: async () => undefined, removeStream: () => undefined });
    waiting.push(stream);
    return tcp.openTcp(stream, target);
  });
  const unexpected = new ChannelStream(257, { sendFrame: async () => undefined, removeStream: () => undefined });
  await expect(tcp.openTcp(unexpected, target)).rejects.toThrow("connection limit");
  const results = Promise.allSettled(pending);
  for (const stream of waiting) stream.close(new Error("Finished"));
  expect((await results).every((connection) => connection.status === "rejected")).toBeTrue();
});

test("imports an archive through the stream window and exports guest bytes", async () => {
  const imports: Uint8Array[] = [];
  const { vm } = createFakeVm({ receiveFrame: (frame, respond) => {
    const send = (kind: ChannelFrame["kind"], payload = new Uint8Array()) =>
      respond({ stream: frame.stream, kind, payload });
    switch (frame.kind) {
      case kinds.open: {
        const target = JSON.parse(Buffer.from(frame.payload).toString());
        send(kinds.opened);
        if (target.target === "export") {
          expect(target.path).toBe("report.txt");
          send(kinds.data, new TextEncoder().encode("report"));
        }
        break;
      }
      case kinds.data:
        imports.push(frame.payload);
        respond({ stream: frame.stream, kind: kinds.credit, payload: encodeCredit(frame.payload.length) });
        break;
      case kinds.end:
        send(kinds.end);
        break;
    }
  } });
  try {
    await vm.waitForReady();
    const files = { "directory/example": Buffer.alloc(300_000, 37).toString("base64") };
    expect(await vm.importFiles(files)).toEqual({ directory: "/home/agent/project" });
    expect(imports.length).toBeGreaterThan(1);
    expect(Buffer.concat(imports)).toEqual(createImportArchive(files));
    expect(Buffer.from(await vm.exportFile("report.txt")).toString()).toBe("report");
  } finally {
    await vm.stop();
  }
});

test("denies custom NAT64 prefixes discovered from host DNS64 even for IP literals", async () => {
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => true,
    isCodeBunPort: () => false,
    isHostAddress: () => false,
    lookupNat64: async () => ["2600:1234:5678::192.0.0.170", "2600:1234:abcd:1:c0:0:ab00:0"],
  });
  const target = { target: "tcp" as const, host: "2600:1234:5678::169.254.169.254", port: 443 };
  expect(await policy.findAddresses(target, signal)).toEqual([]);
  expect(await policy.findAddresses({ ...target, host: "2600:1234:abcd:1:a9:fea9:fe00:0" }, signal)).toEqual([]);
  expect(await policy.findAddresses({ ...target, host: "2606:4700::1111" }, signal))
    .toEqual([{ address: "2606:4700::1111", family: 6, port: 443 }]);
});

test("preserves public A results when AAAA fails and applies the same private-address checks", async () => {
  const resolve6 = async () => { throw Object.assign(new Error("AAAA lookup failed"), { code: "SERVFAIL" }); };
  const resolveAddresses = (host: string, cancellation: AbortSignal) => resolveHostAddresses(host, cancellation, {
    resolve4: async (hostname) => hostname === "private.example." ? ["10.0.0.1"] : ["8.8.8.8"],
    resolve6,
    cancel: () => undefined,
  });
  let isInternetOn = true;
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => isInternetOn, isCodeBunPort: () => false, isHostAddress: () => false, resolveAddresses,
  });
  const target = { target: "tcp" as const, host: "public.example", port: 443 };
  expect(await policy.findAddresses(target, signal)).toEqual([{ address: "8.8.8.8", family: 4, port: 443 }]);
  expect(await policy.findAddresses({ ...target, host: "private.example" }, signal)).toEqual([]);
  isInternetOn = false;
  expect(await policy.findAddresses(target, signal)).toEqual([]);
  const failed = resolveHostAddresses("broken.example", signal, {
    resolve4: async () => { throw new Error("A lookup failed"); },
    resolve6,
    cancel: () => undefined,
  });
  await expect(failed).rejects.toThrow("A lookup failed");
});

test("does not dial when internet access is turned off while the address is resolved", async () => {
  let isInternetOn = true;
  let dials = 0;
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => isInternetOn, isCodeBunPort: () => false, isHostAddress: () => false,
    resolveAddresses: async () => {
      isInternetOn = false;
      return ["8.8.8.8", "1.1.1.1"];
    },
  });
  const tcp = new AutopilotTcp(policy, async () => {
    dials++;
    throw new Error("Unexpected TCP connection");
  });
  const stream = new ChannelStream(1, { sendFrame: async () => undefined, removeStream: () => undefined });
  await expect(tcp.openTcp(stream, { target: "tcp", host: "service.example", port: 443 })).rejects.toThrow();
  expect(dials).toBe(0);
});

test("checks the dynamic CodeBun port again immediately before dialing loopback", async () => {
  let checks = 0;
  let dials = 0;
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => false,
    isCodeBunPort: () => ++checks >= 3,
  });
  await policy.allowPage("http://localhost:3000");
  const tcp = new AutopilotTcp(policy, async () => {
    dials++;
    throw new Error("Unexpected TCP connection");
  });
  const stream = new ChannelStream(1, { sendFrame: async () => undefined, removeStream: () => undefined });
  const opening = tcp.openTcp(stream, { target: "tcp", host: "localhost", port: 3000 });
  await expect(opening).rejects.toThrow("No permitted TCP connection");
  expect(dials).toBe(0);
});

test("waits for the profile shutdown reply before killing the VM", async () => {
  const shutdownId = Promise.withResolvers<number>();
  const { vm, stdout, commands } = createFakeVm({
    hasProfile: true,
    repliesToShutdown: false,
    receiveFrame: (frame) => shutdownId.resolve(readOutgoingControl(frame).id),
  });
  await vm.waitForReady();
  const stopping = vm.stop();
  expect(vm.stop()).toBe(stopping);
  const id = await shutdownId.promise;
  expect(commands).toEqual([]);
  stdout.enqueue(controlFrame({ id, result: null }));
  await stopping;
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
});

test("kills the VM after the profile shutdown reply exceeds three seconds", async () => {
  const { vm, frames, commands } = createFakeVm({ hasProfile: true, repliesToShutdown: false });
  await vm.waitForReady();
  const started = performance.now();
  await vm.stop();
  expect(performance.now() - started).toBeGreaterThanOrEqual(2900);
  expect(frames.map(readOutgoingControl).map(({ command }) => command)).toEqual(["shutdown"]);
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
}, 6000);

test("does not send profile shutdown while the guest is still booting", async () => {
  const { vm, frames, commands } = createFakeVm({ hasProfile: true, isBooting: true });
  await vm.stop();
  expect(frames).toEqual([]);
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
});

test("stops waiting for the profile shutdown reply when Podman exits", async () => {
  const shutdownSent = Promise.withResolvers<void>();
  const { vm, exit, commands } = createFakeVm({
    hasProfile: true,
    repliesToShutdown: false,
    receiveFrame: () => shutdownSent.resolve(),
  });
  await vm.waitForReady();
  const stopping = vm.stop();
  await shutdownSent.promise;
  exit.resolve(0);
  await stopping;
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
}, 1500);

test("enables frame watch at 12 fps for the first listener and disables it for the last", async () => {
  const { vm, frames, stdout } = createFakeVm();
  try {
    await vm.waitForReady();
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const removeFirst = vm.watch(({ jpeg }) => first.resolve(jpeg));
    const removeSecond = vm.watch(({ jpeg }) => second.resolve(jpeg));
    stdout.enqueue(controlFrame({ event: "frame", jpeg: "YWJj", width: 1200, height: 800 }));
    expect(await Promise.all([first.promise, second.promise])).toEqual(["YWJj", "YWJj"]);
    removeFirst();
    await Bun.sleep(0);
    expect(frames.map(readOutgoingControl).map(({ isEnabled }) => isEnabled)).toEqual([true]);
    removeSecond();
    removeSecond();
    await Bun.sleep(0);
    expect(frames.map(readOutgoingControl).map(({ command, isEnabled, framesPerSecond }) =>
      [command, isEnabled, framesPerSecond])).toEqual([["watch", true, 12], ["watch", false, 12]]);
  } finally {
    await vm.stop();
  }
});

test.each([
  { removalCode: 0, existsCode: 0, message: "still exists" },
  { removalCode: 125, existsCode: 125, message: "removal failed" },
])("retries cleanup after Podman reports $existsCode for existence", async ({ removalCode, existsCode, message }) => {
  let attempts = 0;
  const { vm, frames, commands } = createFakeVm({
    hasProfile: true,
    reportCommand: (parameters) => {
      if (parameters[2] === "rm" && ++attempts === 1)
        return { ...successfulCommand(), code: removalCode, stderr: "removal failed" };
      if (parameters[2] === "container" && attempts === 1)
        return { ...successfulCommand(), code: existsCode };
    },
  });
  await vm.waitForReady();
  const stopping = vm.stop();
  expect(vm.stop()).toBe(stopping);
  await expect(stopping).rejects.toThrow(message);
  expect(vm.ended.aborted).toBeTrue();
  const retry = vm.stop();
  expect(retry).not.toBe(stopping);
  await retry;
  expect(vm.stop()).toBe(retry);
  expect(frames.map(readOutgoingControl).map(({ command }) => command)).toEqual(["shutdown"]);
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container", "kill", "rm", "container"]);
});

test("accepts a failed Podman removal when Podman confirms the container is already gone", async () => {
  const { vm, commands } = createFakeVm({
    reportCommand: (parameters) => parameters[2] === "rm"
      ? { ...successfulCommand(), code: 125, stderr: "removal failed" }
      : undefined,
  });
  await vm.waitForReady();
  await vm.stop();
  expect(commands.map((command) => command[2])).toEqual(["kill", "rm", "container"]);
});

test("applies local DNS labels only as suffixes and still checks public-name addresses", async () => {
  const resolved: string[] = [];
  const policy = new AutopilotNetworkPolicy({
    allowsInternet: () => true,
    isCodeBunPort: () => false,
    isHostAddress: () => false,
    resolveAddresses: async (host) => {
      resolved.push(host);
      return host === "internal.private.example.com" ? ["192.168.8.9"] : ["8.8.8.8"];
    },
  });
  const target = { target: "tcp" as const, port: 443 };
  for (const host of ["local.ch", "internal.exemplo.com", "localhost.example", "wordlocal.example"])
    expect(await policy.findAddresses({ ...target, host }, signal)).toEqual([{ address: "8.8.8.8", family: 4, port: 443 }]);
  expect(await policy.findAddresses({ ...target, host: "internal.private.example.com" }, signal)).toEqual([]);
  for (const host of ["printer.lan", "service.local.", "host.INTERNAL", "name.home.arpa", "sub.localhost"])
    expect(await policy.findAddresses({ ...target, host }, signal)).toEqual([]);
  expect(resolved).toEqual(["local.ch", "internal.exemplo.com", "localhost.example", "wordlocal.example", "internal.private.example.com"]);
});

test("handles a failed background stop after guest EOF and allows another attempt", async () => {
  const checked = Promise.withResolvers<void>();
  let attempts = 0;
  const { vm, stdout } = createFakeVm({
    hasProfile: true,
    reportCommand: (parameters) => {
      if (parameters[2] === "rm") attempts++;
      if (parameters[2] === "container" && attempts === 1) {
        checked.resolve();
        return successfulCommand();
      }
    },
  });
  await vm.waitForReady();
  stdout.close();
  await checked.promise;
  await Bun.sleep(0);
  await vm.stop();
  expect(vm.ended.aborted).toBeTrue();
  expect(attempts).toBe(2);
});
