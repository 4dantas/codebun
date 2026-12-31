import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  prepareAgentImage,
  supportedImageEngines,
} from "../src/host/execution/agent-images";
import type { run } from "../../src/adapters/process/process";
import { imageSources } from "../src/host/execution/image-sources";

const agentPath = join(import.meta.dir, "../executor/agent.mjs");
const imageHash = "a".repeat(64);
const imageId = `sha256:${imageHash}`;
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

function podmanResponse(
  code: number,
  output = "",
): Awaited<ReturnType<typeof run>> {
  return {
    code,
    stdout: Buffer.from(output),
    stderr: "",
    timedOut: false,
    truncated: false,
  };
}

function readArgument(argv: string[], flag: string) {
  expect(argv).toContain(flag);
  return argv[argv.indexOf(flag) + 1]!;
}

test("the container copies the executor and all its local imports into /opt", () => {
  const { Containerfile, ...modules } = imageSources;
  const copied = Containerfile.split("\n")
    .filter((line) => line.startsWith("COPY ") && line.endsWith(" /opt/"))
    .flatMap((line) => line.split(/\s+/).slice(1, -1));
  expect(copied.sort()).toEqual(Object.keys(modules).sort());
  const transpiler = new Bun.Transpiler({ loader: "js" });
  for (const source of Object.values(modules)) {
    for (const { path } of transpiler.scanImports(source)) {
      if (path.startsWith("./")) expect(copied).toContain(path.slice(2));
    }
  }
});

test("builds each engine from bundled assets and trusts only Podman's build ID", async () => {
  expect(supportedImageEngines).toEqual(["codex", "claude", "opencode"]);
  const tags: string[] = [];
  for (const engine of supportedImageEngines) {
    let contextPath = "";
    const execute: typeof run = async (argv, options) => {
      if (argv[1] === "info") return podmanResponse(0, "true");
      expect(argv[1]).toBe("build");
      expect(argv).toContain("--http-proxy=false");
      expect(argv).toContain("--layers=true");
      expect(readArgument(argv, "--build-arg")).toBe(
        `CODEBUN_IMAGE_ENGINES=${engine}`,
      );
      const tag = readArgument(argv, "--tag");
      expect(tag).toMatch(/^localhost\/codebun-environment:[a-f0-9]{64}$/);
      expect(readArgument(argv, "--label")).toBe(
        `org.codebun.executor.recipe=${tag.split(":")[1]}`,
      );
      tags.push(tag);
      contextPath = options!.cwd!;
      expect((await readdir(contextPath)).sort()).toEqual(Object.keys(imageSources).sort());
      for (const [name, source] of Object.entries(imageSources)) {
        expect(await readFile(join(contextPath, name), "utf8")).toBe(source);
      }
      expect(
        JSON.parse(await readFile(readArgument(argv, "--authfile"), "utf8")),
      ).toEqual({ auths: {} });
      await writeFile(
        readArgument(argv, "--iidfile"),
        engine === "codex" ? imageHash : `${imageId}\n`,
      );
      return podmanResponse(0, "arbitrary build stdout");
    };
    expect(await prepareAgentImage(engine, execute)).toBe(imageId);
    await expect(readdir(dirname(contextPath))).rejects.toThrow("ENOENT");
  }
  expect(new Set(tags.map((tag) => tag.split(":")[1])).size).toBe(3);
});

test("builds only the selected agents in one image and caches by membership", async () => {
  const selections: string[] = [];
  const execute: typeof run = async (argv) => {
    if (argv[1] === "info") return podmanResponse(0, "true");
    if (argv[1] === "image") return podmanResponse(0);
    selections.push(readArgument(argv, "--build-arg"));
    await writeFile(readArgument(argv, "--iidfile"), imageId);
    return podmanResponse(0);
  };
  await Promise.all([
    prepareAgentImage(["claude", "codex"], execute),
    prepareAgentImage(["codex", "claude"], execute),
  ]);
  await prepareAgentImage(["opencode", "claude"], execute);
  for (const selection of [
    [],
    ["codex", "codex"],
    ["codex", "unsupported"],
    ["codex claude"],
  ])
    await expect(prepareAgentImage(selection, execute)).rejects.toThrow(
      "Unsupported",
    );
  expect(selections).toEqual([
    "CODEBUN_IMAGE_ENGINES=codex claude",
    "CODEBUN_IMAGE_ENGINES=claude opencode",
  ]);
});

test("shares builds and reuses only an existing immutable image ID", async () => {
  let buildCount = 0;
  let isImagePresent = true;
  const execute: typeof run = async (argv) => {
    if (argv[1] === "info") return podmanResponse(0, "true");
    if (argv[1] === "image") {
      expect(argv).toEqual(["podman", "image", "exists", imageId]);
      return podmanResponse(isImagePresent ? 0 : 1);
    }
    buildCount++;
    await writeFile(readArgument(argv, "--iidfile"), imageId);
    return podmanResponse(0);
  };
  await expect(
    Promise.all([
      prepareAgentImage("codex", execute),
      prepareAgentImage("codex", execute),
    ]),
  ).resolves.toEqual([imageId, imageId]);
  expect(await prepareAgentImage("codex", execute)).toBe(imageId);
  expect(buildCount).toBe(1);
  isImagePresent = false;
  expect(await prepareAgentImage("codex", execute)).toBe(imageId);
  expect(buildCount).toBe(2);
});

test("rejects unsupported engines and rootful Podman, and retries a failed build", async () => {
  const unexpected: typeof run = async () => {
    throw new Error("Unexpected Podman command");
  };
  await expect(prepareAgentImage("constructor", unexpected)).rejects.toThrow(
    "Unsupported",
  );
  await expect(
    prepareAgentImage("codex", async () => podmanResponse(0, "false")),
  ).rejects.toThrow("Rootless");

  let buildCount = 0;
  const execute: typeof run = async (argv) => {
    if (argv[1] === "info") return podmanResponse(0, "true");
    expect(argv[1]).toBe("build");
    buildCount++;
    if (buildCount === 1) return { ...podmanResponse(0), timedOut: true };
    await writeFile(
      readArgument(argv, "--iidfile"),
      buildCount === 2 ? "sha256:1234" : imageId,
    );
    return podmanResponse(0);
  };
  await expect(prepareAgentImage("codex", execute)).rejects.toThrow(
    "Could not build",
  );
  await expect(prepareAgentImage("codex", execute)).rejects.toThrow(
    "invalid agent image ID",
  );
  expect(await prepareAgentImage("codex", execute)).toBe(imageId);
});

async function createFixture() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-agent-test-"));
  directories.push(directory);
  return directory;
}

async function writeExecutable(path: string, script: string) {
  await writeFile(path, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
}

async function executeAgent(
  path: string,
  job: object,
  env: Record<string, string>,
) {
  const child = Bun.spawn([process.execPath, path], {
    stdin: Buffer.from(JSON.stringify(job)),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, output, errors };
}

test.each(supportedImageEngines)(
  "checks %s and git without a prompt, project, secret or proxy",
  async (engine) => {
    const directory = await createFixture();
    const versionProbe = `
    if (Bun.argv.at(-1) !== "--version" || await Bun.stdin.text()) process.exit(42);
    if (process.env.CODEX_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.OPENCODE_API_KEY ||
      process.env.HTTP_PROXY || process.env.HTTPS_PROXY) process.exit(43);
    console.log("fake version");
  `;
    await writeExecutable(join(directory, engine), versionProbe);
    await writeExecutable(join(directory, "git"), versionProbe);
    const probe = await executeAgent(
      agentPath,
      { engine, healthCheck: true },
      {
        PATH: directory,
        CODEX_API_KEY: "not-a-real-key",
        ANTHROPIC_API_KEY: "not-a-real-key",
        OPENCODE_API_KEY: "not-a-real-key",
        HTTPS_PROXY: "http://unused.invalid",
        CODEBUN_EGRESS_SOCKET: join(directory, "missing.sock"),
      },
    );
    expect(probe).toEqual({
      code: 0,
      output: '{"text":"codebun-ready"}\n',
      errors: "",
    });
    const missingGateway = await executeAgent(
      agentPath,
      { engine, healthCheck: true, limits: { internet: true } },
      {
        PATH: directory,
        CODEBUN_EGRESS_SOCKET: join(directory, "missing.sock"),
      },
    );
    expect(missingGateway.code).not.toBe(0);
    await rm(join(directory, engine));
    expect(
      (
        await executeAgent(
          agentPath,
          { engine, healthCheck: true },
          { PATH: directory },
        )
      ).code,
    ).not.toBe(0);
  },
);

async function prepareAgentFixture() {
  const directory = await createFixture();
  const work = join(directory, "work");
  const secretPath = join(directory, "engine-credentials");
  const scriptPath = join(directory, "agent.mjs");
  await mkdir(work);
  await writeFile(secretPath, "  mounted-fake-key\n");
  for (const [name, source] of Object.entries(imageSources)) {
    if (!name.endsWith(".mjs")) continue;
    await writeFile(
      join(directory, name),
      source
        .replaceAll('"/work', `"${work}`)
        .replace('"/run/codebun-account/session.json"', JSON.stringify(join(directory, "session.json")))
        .replace('"/run/secrets/engine-credentials"', JSON.stringify(secretPath)),
    );
  }
  return { directory, scriptPath };
}

const accountCli = `
const args = Bun.argv.slice(2);
const home = process.env.HOME;
const engine = Bun.argv[1].split("/").at(-1);
const account = home + ({ codex: "/.codex/auth.json", claude: "/.claude/.credentials.json", opencode: "/opencode.json" })[engine];
if (!process.env.HTTPS_PROXY || process.env.CODEX_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.OPENCODE_API_KEY) process.exit(41);
if (args.includes("login")) {
  const login = { codex: "login --device-auth", claude: "auth login", opencode: "auth login opencode --standalone" };
  if (args.join(" ") !== login[engine]) process.exit(42);
  await Bun.write(account, JSON.stringify({ token: "isolated-" + engine }));
  if (engine === "claude") await Bun.write(home+"/.claude.json", JSON.stringify({ oauthAccount: { name: engine }, projects: ["discard"] }));
} else if (args.includes("export")) {
  console.log(await Bun.file(account).text());
} else if (args.includes("import")) {
  await Bun.write(account, await Bun.stdin.text());
} else {
  if ((await Bun.file(account).json()).token !== "isolated-" + engine || args.includes("--bare")) process.exit(43);
  if (engine === "claude" && (await Bun.file(home+"/.claude.json").json()).oauthAccount.name !== engine) process.exit(44);
  await Bun.write(account, JSON.stringify({ token: "refreshed" }));
  if (engine === "codex") await Bun.write(args[args.indexOf("-o") + 1], "done");
  else if (engine === "opencode") console.log(JSON.stringify({type:"text", part:{text:"done"}}));
  else console.log("done");
}
`;

test.each(supportedImageEngines)(
  "restores only the isolated %s account into a fresh job and saves its refresh",
  async (engine) => {
    const { directory, scriptPath } = await prepareAgentFixture();
    await writeExecutable(join(directory, engine), accountCli);
    const env = {
      PATH: `${directory}:/usr/bin:/bin`,
      CODEBUN_ACCOUNT: engine,
      CODEBUN_EGRESS_SOCKET: join(directory, "egress.sock"),
      CODEX_API_KEY: "unused",
    };
    const login = Bun.spawn([process.execPath, scriptPath, "--login", engine], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await login.exited).toBe(0);
    const saved = Bun.file(join(directory, "session.json"));
    expect(await saved.json()).toEqual({
      credentials: { token: `isolated-${engine}` },
      ...(engine === "claude" ? { oauthAccount: { name: engine } } : {}),
    });
    await rm(join(directory, "work"), { recursive: true });
    const job = {
      engine,
      model: "opencode/model",
      prompt: "test",
      readOnly: true,
      files: {},
      limits: { credentials: true },
    };
    const mismatch = await executeAgent(scriptPath, job, {
      ...env,
      CODEBUN_ACCOUNT: "other",
    });
    expect(mismatch.code).not.toBe(0);
    const completed = await executeAgent(scriptPath, job, env);
    expect(completed.errors).toBe("");
    expect(completed.code).toBe(0);
    expect(JSON.parse(completed.output)).toEqual({ text: "done" });
    expect((await saved.json()).credentials).toEqual({ token: "refreshed" });
  },
);

test.each([
  ["codex", "CODEX_API_KEY"],
  ["claude", "ANTHROPIC_API_KEY"],
  ["opencode", "OPENCODE_API_KEY"],
])("feeds %s the mounted key and returns a git patch", async (engine, key) => {
  const { directory, scriptPath } = await prepareAgentFixture();
  await writeExecutable(
    join(directory, engine),
    `
    const args = Bun.argv.slice(2);
    if (process.env[${JSON.stringify(key)}] !== "mounted-fake-key" ||
        process.env.UNRELATED_TOKEN || process.env.HTTP_PROXY) process.exit(42);
    if (await Bun.stdin.text() !== "working prompt") process.exit(43);
    await Bun.write("new.txt", "new content");
    switch (${JSON.stringify(engine)}) {
      case "codex":
        if (!args.includes("workspace-write") || args.at(-1) !== "-") process.exit(44);
        await Bun.write(args[args.indexOf("-o") + 1], "done");
        break;
      case "claude":
        if (!args.includes("--print") || !args.includes("acceptEdits") ||
            !args.includes("--strict-mcp-config") || args[args.indexOf("--setting-sources") + 1] !== "user" ||
            !args[args.indexOf("--tools") + 1].split(",").includes("Bash") ||
            args[args.indexOf("--allowedTools") + 1] !== "Bash")
          process.exit(45);
        console.log("done");
        break;
      case "opencode":
        if (!args.includes("--standalone") || !args.includes("opencode/model") ||
            !process.env.OPENCODE_CONFIG_PROJECT_DISABLE) process.exit(46);
        console.log(JSON.stringify({ type: "text", part: { text: "do" } }));
        console.log(JSON.stringify({ type: "text", part: { text: "ne" } }));
    }
  `,
  );
  const executed = await executeAgent(
    scriptPath,
    {
      engine,
      model: engine === "opencode" ? "opencode/model" : undefined,
      prompt: "working prompt",
      files: {},
      limits: { credentials: true },
    },
    {
      PATH: `${directory}:/usr/bin:/bin`,
      [key]: "ignored-host-key",
      UNRELATED_TOKEN: "ignored-host-token",
      HTTP_PROXY: "http://unused.invalid",
    },
  );
  expect(executed.errors).toBe("");
  expect(executed.code).toBe(0);
  expect(JSON.parse(executed.output)).toMatchObject({
    text: "done",
    patch: expect.stringContaining("diff --git a/new.txt b/new.txt"),
  });
});

test("refuses to read the mounted secret when credentials are denied", async () => {
  const { directory, scriptPath } = await prepareAgentFixture();
  const executed = await executeAgent(
    scriptPath,
    {
      engine: "codex",
      limits: { credentials: false },
    },
    { PATH: directory, CODEX_API_KEY: "ignored-host-key" },
  );
  expect(executed.code).not.toBe(0);
  expect(executed.errors).toContain("Engine credentials are not allowed");
  expect(executed.output).toBe("");
});

test("forwards CONNECT and binary bytes in both directions through the Unix socket", async () => {
  const { directory, scriptPath } = await prepareAgentFixture();
  const socketPath = join(directory, "proxy.sock");
  const clientBytes = Buffer.concat([
    Buffer.from(
      "CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n",
    ),
    Buffer.from([0x00, 0xff, 0x01]),
  ]);
  const serverBytes = Buffer.concat([
    Buffer.from("HTTP/1.1 200 Connection established\r\n\r\n"),
    Buffer.from([0xfa, 0x00, 0x08]),
  ]);
  const packets: Buffer[] = [];
  const upstream = createServer({ allowHalfOpen: true }, (connection) => {
    connection.on("data", (packet) => packets.push(Buffer.from(packet)));
    connection.on("end", () => connection.end(serverBytes));
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(socketPath, resolve);
  });
  try {
    await writeExecutable(
      join(directory, "codex"),
      `
      import { createConnection } from "node:net";
      if (process.env.HTTP_PROXY !== process.env.HTTPS_PROXY ||
          process.env.http_proxy !== process.env.HTTP_PROXY ||
          process.env.https_proxy !== process.env.HTTPS_PROXY) process.exit(42);
      if (!Bun.argv.includes("read-only")) process.exit(43);
      const proxy = new URL(process.env.HTTPS_PROXY);
      if (proxy.hostname !== "127.0.0.1") process.exit(44);
      const socket = createConnection({host: proxy.hostname, port: Number(proxy.port)});
      socket.setTimeout(1000, () => socket.destroy(new Error("Proxy request timed out")));
      socket.end(Buffer.from("${clientBytes.toString("hex")}", "hex"));
      const received = [];
      for await (const packet of socket) received.push(packet);
      await Bun.write(Bun.argv[Bun.argv.indexOf("-o") + 1], Buffer.concat(received).toString("hex"));
    `,
    );
    const executed = await executeAgent(
      scriptPath,
      {
        engine: "codex",
        readOnly: true,
        files: {},
        prompt: "",
        limits: { credentials: true },
      },
      { PATH: `${directory}:/usr/bin:/bin`, CODEBUN_EGRESS_SOCKET: socketPath },
    );
    expect(executed.errors).toBe("");
    expect(executed.code).toBe(0);
    expect(Buffer.concat(packets)).toEqual(clientBytes);
    expect(JSON.parse(executed.output)).toEqual({
      text: serverBytes.toString("hex"),
    });
  } finally {
    upstream.close();
  }
});

const accountRefreshCli = (outcome: "failure" | "rejected") => `
const args = Bun.argv.slice(2);
const account = process.env.HOME + "/.codex/auth.json";
if (args.join(" ") === "login --device-auth") {
  await Bun.write(account, JSON.stringify({ token: "isolated" }));
} else {
  if ((await Bun.file(account).json()).token !== "isolated") process.exit(43);
  await Bun.write(account, JSON.stringify({ token: "refreshed-${outcome}" }));
  ${
    outcome === "failure"
      ? 'console.error("job failed"); process.exit(9);'
      : 'console.error("401 Unauthorized"); process.exit(1);'
  }
}
`;

test.each(["failure", "rejected"] as const)(
  "saves refreshed account tokens when a job ends with %s",
  async (outcome) => {
    const { directory, scriptPath } = await prepareAgentFixture();
    await writeExecutable(join(directory, "codex"), accountRefreshCli(outcome));
    const env = {
      PATH: `${directory}:/usr/bin:/bin`,
      CODEBUN_ACCOUNT: "codex",
      CODEBUN_EGRESS_SOCKET: join(directory, "egress.sock"),
    };
    const login = Bun.spawn(
      [process.execPath, scriptPath, "--login", "codex"],
      {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await login.exited).toBe(0);
    const executed = await executeAgent(
      scriptPath,
      {
        engine: "codex",
        prompt: "test",
        readOnly: true,
        files: {},
        limits: { credentials: true },
      },
      env,
    );
    expect(executed.code).toBe(outcome === "rejected" ? 77 : 1);
    expect(executed.output).toBe("");
    expect(
      (await Bun.file(join(directory, "session.json")).json()).credentials,
    ).toEqual({ token: `refreshed-${outcome}` });
  },
);

test("only line-start provider authentication errors reject credentials", async () => {
  const { directory, scriptPath } = await prepareAgentFixture();
  await writeExecutable(
    join(directory, "codex"),
    `
    console.error("upstream logged 401 Unauthorized in its request log");
    process.exit(1);
  `,
  );
  const executed = await executeAgent(
    scriptPath,
    {
      engine: "codex",
      readOnly: true,
      files: {},
      prompt: "Check",
      limits: { credentials: true },
    },
    { PATH: `${directory}:/usr/bin:/bin` },
  );
  expect(executed.code).not.toBe(0);
  expect(executed.code).not.toBe(77);
  expect(executed.output).toBe("");
});

test("reports rejected provider keys without forwarding sensitive CLI output", async () => {
  const { directory, scriptPath } = await prepareAgentFixture();
  await writeExecutable(
    join(directory, "codex"),
    `
    console.error("401 Unauthorized", process.env.CODEX_API_KEY);
    process.exit(1);
  `,
  );
  const executed = await executeAgent(
    scriptPath,
    {
      engine: "codex",
      readOnly: true,
      files: {},
      prompt: "Check",
      limits: { credentials: true },
    },
    { PATH: `${directory}:/usr/bin:/bin` },
  );
  expect(executed).toEqual({ code: 77, output: "", errors: "" });
});

test("the managed image executes approved checks independently of the agent's reply and preserves usage", async () => {
  const { directory, scriptPath } = await prepareAgentFixture();
  await writeExecutable(
    join(directory, "claude"),
    `
    if (!await Bun.file("fixture.txt").exists()) process.exit(40);
    console.log(JSON.stringify({result:"all good", usage:{input_tokens:31, output_tokens:14},total_cost_usd:0.02}));
  `,
  );
  await writeExecutable(
    join(directory, "check-network"),
    [
      "if (!process.env.HTTPS_PROXY) process.exit(41)",
      "if (process.env.ANTHROPIC_API_KEY) process.exit(42)",
    ].join("\n"),
  );
  const executed = await executeAgent(
    scriptPath,
    {
      engine: "claude",
      prompt: "verify",
      files: {},
      limits: { credentials: true },
      recipe: {
        tools: ["git"],
        prepare: [["check-network"], ["touch", "fixture.txt"]],
        verify: [
          ["test", "-e", "fixture.txt"],
          ["false"],
          ["missing-check-command"],
          ["check-network"],
        ],
      },
    },
    {
      PATH: directory + ":/usr/bin:/bin",
      CODEBUN_EGRESS_SOCKET: join(directory, "egress.sock"),
    },
  );
  expect(executed.code).toBe(0);
  expect(JSON.parse(executed.output)).toMatchObject({
    text: "all good",
    usage: { inputTokens: 31, outputTokens: 14, costUsd: 0.02 },
    checks: [
      { command: "test -e fixture.txt", passed: true },
      { command: "false", passed: false },
      { command: "missing-check-command", passed: false },
      { command: "check-network", passed: true },
    ],
  });
});

test.each(["steps", "complete"])(
  "the managed image gates Goal checks on completion for %s",
  async (action) => {
    const { directory, scriptPath } = await prepareAgentFixture();
    const nonce = crypto.randomUUID();
    const request =
      action === "complete"
        ? { action, evidence: "verified" }
        : { action, steps: [{ title: "Check", status: "done" }] };
    const result = JSON.stringify({ codebun: nonce, request });
    await writeExecutable(
      join(directory, "claude"),
      "console.log(" + JSON.stringify(JSON.stringify({ result })) + ")",
    );
    const executed = await executeAgent(
      scriptPath,
      {
        engine: "claude",
        prompt: "verify",
        files: {},
        limits: { credentials: true },
        recipe: { tools: [], prepare: [], verify: [["true"]] },
        completion: { nonce, checks: [["false"]] },
      },
      { PATH: directory + ":/usr/bin:/bin" },
    );
    expect(executed.code).toBe(0);
    expect(
      JSON.parse(executed.output).checks.map(
        (check: { passed: boolean }) => check.passed,
      ),
    ).toEqual(action === "complete" ? [true, false] : [true]);
  },
);

interface EditingJob {
  prepare?: string[][];
  verify?: string[][];
  edit: string;
  files?: Record<string, string>;
  completion?: object;
  reply?: string;
}

const encode = (text: string) => Buffer.from(text).toString("base64");
const ignoredFile = { ".gitignore": encode("x\n") };
const commitEverything =
  "git add -A; git -c user.name=T -c user.email=t@t commit -qm committed";
const gitChecks = [
  "diff --check",
  "diff --check HEAD",
  "diff --cached --quiet",
  "diff --quiet",
].map((options) => ["git", ...options.split(" ")]);

async function executeEditingJob({
  prepare = [],
  verify = [],
  edit,
  files,
  completion,
  reply = "edited",
}: EditingJob) {
  const { directory, scriptPath } = await prepareAgentFixture();
  await writeExecutable(
    join(directory, "claude"),
    `Bun.spawnSync(${JSON.stringify(["sh", "-ec", edit])}); console.log(JSON.stringify({ result: ${JSON.stringify(reply)} }));`,
  );
  const executed = await executeAgent(
    scriptPath,
    {
      engine: "claude",
      prompt: "edit",
      readOnly: false,
      files: files ?? { "main.txt": encode("before\n") },
      limits: { credentials: true },
      recipe: { tools: [], prepare, verify },
      completion,
    },
    { PATH: directory + ":/usr/bin:/bin" },
  );
  expect(executed.errors).toBe("");
  const delivery = JSON.parse(executed.output) as {
    patch: string;
    checks: {
      command: string;
      passed: boolean;
      kind: string;
      origin: string;
    }[];
  };
  const patchedFiles = delivery.patch
    .split("\n")
    .filter((line) => line.startsWith("diff --git "))
    .map((line) => line.split(" b/")[1]);
  return {
    ...delivery,
    patchedFiles,
    passed: delivery.checks.map((check) => check.passed),
  };
}

test.each([
  [
    "an edit with trailing whitespace",
    { edit: 'printf "bad  \\n" > main.txt' },
    ["main.txt"],
    [false, false, true, false],
  ],
  [
    "a new file with trailing whitespace",
    { edit: 'printf "bad  \\n" > added.txt' },
    ["added.txt"],
    [false, false, true, false],
  ],
  [
    "an ignored file the agent adds by force",
    { edit: 'printf "bad  \\n" > x; git add -f x', files: ignoredFile },
    ["x"],
    [false, false, true, false],
  ],
  [
    "a deleted file",
    { edit: "rm main.txt" },
    ["main.txt"],
    [true, true, true, false],
  ],
  [
    "an edit the agent commits",
    {
      edit: "echo new > main.txt; git -c user.name=T -c user.email=t@t commit -qam edit",
    },
    ["main.txt"],
    [true, true, true, false],
  ],
  [
    "an ignored file the preparation removes and the agent recreates",
    {
      prepare: [["rm", "x"]],
      edit: "echo new > x",
      files: { ...ignoredFile, x: encode("old\n") },
    },
    ["x"],
    [true, true, true, false],
  ],
  [
    "an attachment the agent changes",
    {
      edit: 'printf "bad  \\n" > .codebun-attachments/note.txt',
      files: { ".codebun-attachments/note.txt": encode("note\n") },
    },
    [],
    [true, true, true, true],
  ],
  [
    "whitespace the preparation leaves in a file the agent does not edit",
    {
      prepare: [
        ["sh", "-c", 'printf "bad  \\n" > main.txt; echo made > generated.txt'],
      ],
      edit: "echo clean > other.txt",
    },
    ["other.txt"],
    [true, true, true, false],
  ],
  [
    "whitespace the preparation leaves in a file the agent edits",
    {
      prepare: [["sh", "-c", 'printf "bad  \\n" > main.txt']],
      edit: "echo good >> main.txt",
    },
    ["main.txt"],
    [false, false, true, false],
  ],
  [
    "an edit over a file the preparation commits",
    {
      prepare: [["sh", "-c", `echo prepared >> main.txt; ${commitEverything}`]],
      edit: "echo edited >> main.txt",
    },
    ["main.txt"],
    [true, true, true, false],
  ],
  [
    "whitespace in a directory that replaces a file",
    {
      edit: 'rm main.txt; mkdir main.txt; printf "bad  \\n" > main.txt/nested',
    },
    ["main.txt", "main.txt/nested"],
    [false, false, false, false],
  ],
  [
    "whitespace in a file that replaces a directory",
    {
      edit: 'rm -r folder; printf "bad  \\n" > folder',
      files: { "folder/nested": encode("old\n") },
    },
    ["folder", "folder/nested"],
    [false, false, false, false],
  ],
  [
    "an ignored file inside a directory that replaces a file",
    {
      edit: "rm main.txt; mkdir main.txt; echo new > main.txt/kept; echo new > main.txt/x",
      files: { ...ignoredFile, "main.txt": encode("before\n") },
    },
    ["main.txt", "main.txt/kept"],
    [true, true, false, false],
  ],
] as [string, EditingJob, string[], boolean[]][])(
  "the recipe checks see the delivered patch as unstaged changes: %s",
  async (_scenario, job, patchedFiles, passed) => {
    const reply = await executeEditingJob({ ...job, verify: gitChecks });
    expect(reply.patchedFiles).toEqual(patchedFiles);
    expect(reply.passed).toEqual(passed);
  },
);

test("a patch over files the preparation changed applies to the project as it was sent", async () => {
  const reply = await executeEditingJob({
    prepare: [
      [
        "sh",
        "-c",
        `echo prepared >> main.txt; rm removed.txt; mkdir removed.txt; echo inside > removed.txt/nested.txt; ${commitEverything}`,
      ],
    ],
    edit: "echo edited >> main.txt; echo edited > removed.txt/nested.txt",
    files: { "main.txt": encode("before\n"), "removed.txt": encode("file\n") },
  });
  const original = await createFixture();
  await writeFile(join(original, "main.txt"), "before\n");
  await writeFile(join(original, "removed.txt"), "file\n");
  const applied = Bun.spawnSync(["git", "apply", "-"], {
    cwd: original,
    stdin: Buffer.from(reply.patch),
  });
  expect(applied.stderr.toString()).toBe("");
  expect(await readFile(join(original, "main.txt"), "utf8")).toBe(
    "before\nprepared\nedited\n",
  );
  expect(await readFile(join(original, "removed.txt/nested.txt"), "utf8")).toBe(
    "edited\n",
  );
});

test("text that is not UTF-8 reaches the project byte for byte", async () => {
  const reply = await executeEditingJob({
    edit: "printf '\\377\\120\\377' > main.txt",
    verify: [["sh", "-c", "test ! -e .git/info/attributes"]],
  });
  expect(reply.passed).toEqual([true]);
  const original = await createFixture();
  await writeFile(join(original, "main.txt"), "before\n");
  const applied = Bun.spawnSync(["git", "apply", "-"], {
    cwd: original,
    stdin: Buffer.from(reply.patch),
  });
  expect(applied.stderr.toString()).toBe("");
  expect([...(await readFile(join(original, "main.txt")))]).toEqual([
    0xff, 0x50, 0xff,
  ]);
});

test("attributes the preparation configures survive a delivery that is not UTF-8", async () => {
  const reply = await executeEditingJob({
    prepare: [
      [
        "sh",
        "-c",
        "mkdir -p .git/info; echo 'other.txt whitespace=tab-in-indent' > .git/info/attributes",
      ],
    ],
    edit: "printf '\\377' > main.txt; printf '\\tindented\\n' > other.txt",
    verify: [["git", "diff", "--check"]],
  });
  expect(reply.patchedFiles).toEqual(["main.txt", "other.txt"]);
  expect(reply.passed).toEqual([false]);
});

test("files generated by the recipe preparation alone leave no patch, so the principal can still act", async () => {
  const nonce = crypto.randomUUID();
  const reply = await executeEditingJob({
    prepare: [["touch", "generated.txt"]],
    edit: "true",
    reply: JSON.stringify({
      codebun: nonce,
      request: { action: "complete", evidence: "all set" },
    }),
    completion: { nonce, checks: [["true"]] },
  });
  expect(reply.patch).toBe("");
  expect(reply.checks).toEqual([
    { command: "true", kind: "custom", origin: "remote", passed: true },
  ]);
});

test("thousands of long paths do not overflow the command line while collecting the patch", async () => {
  const longName = "p".repeat(210);
  const reply = await executeEditingJob({
    edit: `for number in $(seq 10000); do echo ok > ${longName}$number; done`,
  });
  expect(reply.patchedFiles).toHaveLength(10000);
}, 60_000);
