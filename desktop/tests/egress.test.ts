import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  run,
  type RunOptions,
  type RunResult,
} from "../../src/adapters/process/process";
import proxyScript from "../executor/egress-proxy.js.txt" with { type: "text" };
import { startManagedEgress } from "../src/host/execution/egress";

const BUN_IMAGE = "docker.io/oven/bun:1.4.3";
const SOCKET_LOCATION = "/run/codebun-egress/proxy.sock";
const TEST_TIMEOUT_MS = 20_000;
const SOCKET_TEST_TIMEOUT_MS = 3_000;
const HEADER_LIMIT_BYTES = 8192;
const MAX_PROXY_CONNECTIONS = 32;

function podmanResult(changes: Partial<RunResult> = {}): RunResult {
  return {
    code: 0,
    stdout: Buffer.alloc(0),
    stderr: "",
    timedOut: false,
    truncated: false,
    ...changes,
  };
}

function recordPodman(
  respond?: (command: string, options: RunOptions) => RunResult | undefined,
) {
  const calls: { argv: string[]; options: RunOptions; command: string }[] = [];
  const execute: typeof run = async (argv, options = {}) => {
    expect(argv[0]).toBe("podman");
    const command =
      argv[1] === "volume" ? argv.slice(1, 3).join(" ") : argv[1]!;
    calls.push({ argv, options, command });
    return (
      respond?.(command, options) ??
      podmanResult({
        stdout: Buffer.from(command === "info" ? "true\n" : ""),
      })
    );
  };
  return {
    calls,
    execute,
    commands: () => calls.map(({ command }) => command),
  };
}

const START_COMMANDS = ["info", "volume create", "run", "exec"];
const CLEANUP_COMMANDS = ["rm", "volume rm"];

describe("gerenciamento da saída isolada", () => {
  test("usa a imagem local do agente e expõe somente o socket pelo volume", async () => {
    const podman = recordPodman();
    const signal = new AbortController().signal;
    const egress = await startManagedEgress(
      "codex",
      podman.execute,
      signal,
      BUN_IMAGE,
    );
    const volume = podman.calls[1]!.argv.at(-1)!;
    const sidecar = podman.calls[2]!.argv;
    expect(podman.commands()).toEqual(START_COMMANDS);
    expect(egress.args).toEqual([
      "--network=none",
      `--env=CODEBUN_EGRESS_SOCKET=${SOCKET_LOCATION}`,
      `--volume=${volume}:/run/codebun-egress:ro,nocopy,z`,
    ]);
    expect(sidecar).toContain(`--name=${volume}`);
    expect(sidecar).toContain(
      `--volume=${volume}:/run/codebun-egress:rw,nocopy,z`,
    );
    expect(sidecar).toContain("--network=pasta:--no-map-gw,--ipv4-only");
    expect(sidecar).toContain("--unsetenv-all");
    expect(sidecar).toContain("--http-proxy=false");
    expect(sidecar).toContain("--default-mounts-file=/dev/null");
    expect(sidecar).toContain("--cap-drop=all");
    expect(sidecar).toContain("--pull=never");
    expect(sidecar.slice(-5, -1)).toEqual([
      "--entrypoint",
      "bun",
      BUN_IMAGE,
      "-e",
    ]);
    expect(
      sidecar.filter((argument) =>
        /^--(mount|secret|volume)(=|$)/.test(argument),
      ),
    ).toEqual([`--volume=${volume}:/run/codebun-egress:rw,nocopy,z`]);
    expect(
      podman.calls.every(({ options }) => options.input === undefined),
    ).toBe(true);
    await Promise.all([egress.close(), egress.close()]);
    expect(podman.commands()).toEqual([...START_COMMANDS, ...CLEANUP_COMMANDS]);
    expect(podman.calls.slice(-2).map(({ argv }) => argv.at(-1))).toEqual([
      volume,
      volume,
    ]);
  });

  test.each([
    ["codex", ["api.openai.com", "auth.openai.com", "chatgpt.com"]],
    ["claude", ["api.anthropic.com", "claude.ai", "platform.claude.com"]],
    ["opencode", ["opencode.ai", "models.dev"]],
  ] as const)("usa os endpoints exatos de %s", async (engine, hosts) => {
    const podman = recordPodman();
    const egress = await startManagedEgress(
      engine,
      podman.execute,
      new AbortController().signal,
      BUN_IMAGE,
    );
    try {
      const script = podman.calls[2]!.argv.at(-1)!;
      const configuration = JSON.stringify({
        socketPath: SOCKET_LOCATION,
        hosts,
      });
      expect(script.endsWith(`\nstartProxy(${configuration});`)).toBe(true);
    } finally {
      await egress.close();
    }
  });

  test("recusa engines desconhecidos, opções no nome da imagem e Podman rootful", async () => {
    const podman = recordPodman(() =>
      podmanResult({ stdout: Buffer.from("false\n") }),
    );
    const signal = new AbortController().signal;
    await expect(
      startManagedEgress("constructor", podman.execute, signal, BUN_IMAGE),
    ).rejects.toThrow("indisponível");
    await expect(
      startManagedEgress("codex", podman.execute, signal, "--privileged"),
    ).rejects.toThrow("imagem local");
    await expect(
      startManagedEgress("codex", podman.execute, signal, BUN_IMAGE),
    ).rejects.toThrow("rootless");
    expect(podman.commands()).toEqual(["info"]);
  });

  test.each(["volume create", "run", "exec"])(
    "limpa recursos quando %s falha",
    async (failedCommand) => {
      const podman = recordPodman((command) => {
        if (command === failedCommand) throw new Error("falha simulada");
        if (command === "volume rm") return podmanResult({ code: 1 });
      });
      await expect(
        startManagedEgress(
          "codex",
          podman.execute,
          new AbortController().signal,
          BUN_IMAGE,
        ),
      ).rejects.toThrow("falha simulada");
      expect(podman.commands()).toEqual([
        ...START_COMMANDS.slice(0, START_COMMANDS.indexOf(failedCommand) + 1),
        ...CLEANUP_COMMANDS,
      ]);
    },
  );

  test("tenta novamente quando o socket ainda está sendo criado", async () => {
    let probes = 0;
    const podman = recordPodman((command) => {
      if (command === "exec" && probes++ === 0)
        return podmanResult({ code: 1 });
    });
    const egress = await startManagedEgress(
      "codex",
      podman.execute,
      new AbortController().signal,
      BUN_IMAGE,
    );
    await egress.close();
    expect(podman.commands()).toEqual([
      ...START_COMMANDS,
      "exec",
      ...CLEANUP_COMMANDS,
    ]);
  });

  test("aguarda a criação do sidecar antes de remover recursos no cancelamento", async () => {
    const cancellation = new AbortController();
    const launch = Promise.withResolvers<void>();
    const finishLaunch = Promise.withResolvers<void>();
    const podman = recordPodman();
    const execute: typeof run = async (argv, options) => {
      if (argv[1] === "run") {
        launch.resolve();
        await finishLaunch.promise;
      }
      return podman.execute(argv, options);
    };
    const starting = startManagedEgress(
      "codex",
      execute,
      cancellation.signal,
      BUN_IMAGE,
    );
    await launch.promise;
    cancellation.abort(new Error("cancelado"));
    expect(podman.commands()).toEqual(["info", "volume create"]);
    finishLaunch.resolve();
    await expect(starting).rejects.toThrow("cancelado");
    expect(podman.commands()).toEqual([
      "info",
      "volume create",
      "run",
      ...CLEANUP_COMMANDS,
    ]);
    expect(
      podman.calls
        .slice(1)
        .every(({ options }) => options.signal === undefined),
    ).toBe(true);
  });

  test("cancela após iniciar e aguarda o agente liberar o volume", async () => {
    const cancellation = new AbortController();
    let volumeRemovals = 0;
    const sidecarRemoval = Promise.withResolvers<void>();
    const podman = recordPodman((command) => {
      if (command === "rm") sidecarRemoval.resolve();
      if (command === "volume rm" && volumeRemovals++ === 0)
        return podmanResult({ code: 2 });
    });
    const egress = await startManagedEgress(
      "codex",
      podman.execute,
      cancellation.signal,
      BUN_IMAGE,
    );
    cancellation.abort();
    await sidecarRemoval.promise;
    await egress.close();
    expect(podman.commands()).toEqual([
      ...START_COMMANDS,
      ...CLEANUP_COMMANDS,
      "volume rm",
    ]);
  });

  test("permite repetir a limpeza após falha e tenta remover ambos os recursos", async () => {
    let containerRemovals = 0;
    const podman = recordPodman((command) => {
      if (command === "rm" && containerRemovals++ === 0)
        return podmanResult({ timedOut: true });
    });
    const egress = await startManagedEgress(
      "codex",
      podman.execute,
      new AbortController().signal,
      BUN_IMAGE,
    );
    await expect(egress.close()).rejects.toThrow("limpar");
    await egress.close();
    expect(podman.commands()).toEqual([
      ...START_COMMANDS,
      ...CLEANUP_COMMANDS,
      ...CLEANUP_COMMANDS,
    ]);
  });
});

async function withProxy(
  addresses: readonly string[],
  exercise: (socketPath: string) => Promise<void>,
  replyBytes = 0,
) {
  const directory = await mkdtemp(join(tmpdir(), "codebun-egress-test-"));
  const socketPath = join(directory, "proxy.sock");
  const testProxy = `
    import { PassThrough } from "node:stream";
    const server = startProxy({
      socketPath: ${JSON.stringify(socketPath)},
      hosts: ["api.openai.com"],
      resolveAddresses(hostname) {
        if (hostname !== "api.openai.com") throw new Error("hostname inesperado");
        return ${JSON.stringify(addresses)};
      },
      connectUpstream(options) {
        if (options.host !== "8.8.8.8" || options.port !== 443 || options.family !== 4)
          throw new Error("destino inesperado");
        if (${replyBytes}) {
          const upstream = new PassThrough({ allowHalfOpen: true });
          queueMicrotask(() => {
            upstream.emit("connect");
            upstream.end(Buffer.alloc(${replyBytes}, 1));
          });
          return upstream;
        }
        const upstream = new PassThrough();
        queueMicrotask(() => upstream.emit("connect"));
        return upstream;
      },
    });
    server.once("listening", () => console.log("ready"));
  `;
  const proxy = Bun.spawn(
    [process.execPath, "-e", `${proxyScript}\n${testProxy}`],
    {
      stdout: "pipe",
      stderr: "inherit",
      env: {},
    },
  );
  try {
    const reader = proxy.stdout.getReader();
    const ready = await reader.read();
    reader.releaseLock();
    expect(Buffer.from(ready.value ?? []).toString()).toBe("ready\n");
    await exercise(socketPath);
  } finally {
    proxy.kill();
    await proxy.exited;
    await rm(directory, { recursive: true, force: true });
  }
}

function requestProxy(
  socketPath: string,
  request: string,
  tail = "",
  echoed = "",
) {
  return new Promise<string>((resolve, reject) => {
    const client = connect(socketPath);
    let reply = "";
    client.setTimeout(SOCKET_TEST_TIMEOUT_MS, () =>
      client.destroy(new Error("socket sem resposta")),
    );
    client.once("error", reject);
    client.once("close", () => resolve(reply));
    client.once("connect", async () => {
      client.write(request);
      if (tail) {
        await Bun.sleep(10);
        if (!client.destroyed) client.write(tail);
      }
    });
    client.on("data", (chunk: Buffer) => {
      reply += chunk.toString();
      if (echoed && reply.endsWith(echoed)) client.destroy();
    });
  });
}

describe("proxy CONNECT", () => {
  test("preserva a resposta para um leitor lento após fechar a escrita", async () => {
    const responseBytes = 16 * 1024 * 1024;
    await withProxy(
      ["8.8.8.8"],
      async (socketPath) => {
        const client = connect(socketPath);
        client.end("CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n");
        await Bun.sleep(100);
        let received = 0;
        for await (const chunk of client) received += chunk.length;
        expect(received).toBe(
          responseBytes + "HTTP/1.1 200 Connection Established\r\n\r\n".length,
        );
      },
      responseBytes,
    );
  });
  test("repassa bytes em ambas as direções com DNS simulado e disca o IP validado", async () => {
    await withProxy(["8.8.8.8", "1.1.1.1"], async (socketPath) => {
      const reply = await requestProxy(
        socketPath,
        "CONNECT API.OPENAI.COM:443 HTTP/1.1\r\nHost: api.openai.com",
        "\r\n\r\narquivo-fictício",
        "arquivo-fictício",
      );
      expect(reply).toBe(
        "HTTP/1.1 200 Connection Established\r\n\r\narquivo-fictício",
      );
    });
  });

  test("recusa métodos, portas e autoridades fora da política e limita cabeçalhos", async () => {
    await withProxy(["8.8.8.8"], async (socketPath) => {
      const requests = [
        ["GET https://api.openai.com/ HTTP/1.1\r\n\r\n", 400],
        ["CONNECT api.openai.com:80 HTTP/1.1\r\n\r\n", 400],
        [
          "CONNECT api.openai.com:443 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
          400,
        ],
        ["CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n", 403],
        ["CONNECT api.openai.com.example:443 HTTP/1.1\r\n\r\n", 403],
        ["CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n", 403],
        ["CONNECT [::1]:443 HTTP/1.1\r\n\r\n", 400],
        [
          `CONNECT api.openai.com:443 HTTP/1.1\r\nX-Long: ${"a".repeat(HEADER_LIMIT_BYTES)}\r\n\r\n`,
          431,
        ],
      ] as const;
      for (const [request, status] of requests)
        expect(await requestProxy(socketPath, request)).toStartWith(
          `HTTP/1.1 ${status} `,
        );
    });
  });

  test("limita conexões simultâneas", async () => {
    await withProxy(["8.8.8.8"], async (socketPath) => {
      const clients = Array.from({ length: MAX_PROXY_CONNECTIONS }, () =>
        connect(socketPath),
      );
      try {
        await Promise.all(
          clients.map(
            (client) =>
              new Promise<void>((resolve, reject) => {
                client.once("connect", resolve);
                client.once("error", reject);
              }),
          ),
        );
        const excessConnection = connect(socketPath);
        await new Promise<void>((resolve, reject) => {
          excessConnection.setTimeout(SOCKET_TEST_TIMEOUT_MS, () =>
            excessConnection.destroy(
              new Error("a conexão excedente ficou aberta"),
            ),
          );
          excessConnection.once("error", reject);
          excessConnection.once("close", () => resolve());
        });
      } finally {
        for (const client of clients) client.destroy();
      }
    });
  });

  test.each(
    [
      [],
      ["0.0.0.0"],
      ["10.1.2.3"],
      ["100.64.0.1"],
      ["127.0.0.1"],
      ["169.254.169.254"],
      ["172.31.255.255"],
      ["192.168.1.1"],
      ["198.19.0.1"],
      ["203.0.113.1"],
      ["224.0.0.1"],
      ["240.0.0.1"],
      ["::ffff:127.0.0.1"],
      ["8.8.8.8", "10.0.0.1"],
    ].map((addresses) => ({ addresses })),
  )("bloqueia a resposta DNS $addresses", async ({ addresses }) => {
    await withProxy(addresses, async (socketPath) => {
      const reply = await requestProxy(
        socketPath,
        "CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n",
      );
      expect(reply).toStartWith("HTTP/1.1 403 Forbidden");
    });
  });
});

const canRunRootless =
  Bun.which("podman") !== null &&
  Bun.spawnSync(["podman", "info", "--format", "{{.Host.Security.Rootless}}"], {
    stderr: "ignore",
  })
    .stdout.toString()
    .trim() === "true";
const hasLocalBunImage =
  canRunRootless &&
  Bun.spawnSync(["podman", "image", "exists", BUN_IMAGE], { stderr: "ignore" })
    .exitCode === 0;

test.skipIf(!hasLocalBunImage)(
  "Podman rootless compartilha somente o socket com o agente sem rede",
  async () => {
    const egress = await startManagedEgress(
      "codex",
      run,
      new AbortController().signal,
      BUN_IMAGE,
    );
    const volume = egress.args[2]!.slice("--volume=".length).split(":")[0]!;
    try {
      const agent = await run(
        [
          "podman",
          "run",
          "--rm",
          "--pull=never",
          "--timeout=5",
          "--http-proxy=false",
          "--unsetenv-all",
          "--env=PATH=/usr/local/bin:/usr/bin:/bin",
          "--user=65534:65534",
          "--cap-drop=all",
          "--security-opt=no-new-privileges",
          ...egress.args,
          "--entrypoint",
          "bun",
          BUN_IMAGE,
          "-e",
          `
        import { readdirSync, statSync, writeFileSync } from "node:fs";
        import { connect } from "node:net";
        import { networkInterfaces } from "node:os";
        import { dirname } from "node:path";
        const socketPath = process.env.CODEBUN_EGRESS_SOCKET;
        const volumeDirectory = dirname(socketPath);
        console.log(JSON.stringify(readdirSync(volumeDirectory)));
        if (!statSync(socketPath).isSocket()) process.exit(2);
        if (Object.keys(networkInterfaces()).some((name) => name !== "lo")) process.exit(3);
        try {
          writeFileSync(volumeDirectory + "/write-probe", "");
          process.exit(4);
        } catch (error) {
          if (error.code !== "EROFS") throw error;
        }
        const proxy = connect(socketPath);
        proxy.once("connect", () => proxy.write("CONNECT 192.168.0.1:443 HTTP/1.1\\r\\n\\r\\n"));
        proxy.pipe(process.stdout);
      `,
        ],
        { timeoutMs: TEST_TIMEOUT_MS },
      );
      expect(agent.stderr).toBe("");
      expect(agent.code).toBe(0);
      expect(agent.stdout.toString()).toStartWith(
        '["proxy.sock"]\nHTTP/1.1 403 Forbidden\r\n',
      );
    } finally {
      await egress.close();
    }
    expect((await run(["podman", "container", "exists", volume])).code).toBe(1);
    expect((await run(["podman", "volume", "exists", volume])).code).toBe(1);
  },
  TEST_TIMEOUT_MS,
);
