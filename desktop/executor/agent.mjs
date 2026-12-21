import { lstatSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";

const CREDENTIAL_REJECTED = 77;
const authenticationFailure =
  /invalid[_ ](?:x-)?api[_ -]key|incorrect api key|authentication_error|(?:^|\r?\n)\s*(?:error[:\s]+)?401\s+unauthorized\b/i;
const structuredAuthenticationFailure =
  /invalid[_ ](?:x-)?api[_ -]key|incorrect api key|authentication_error|401 unauthorized/i;

class CredentialRejected extends Error {}

const project = "/work/project";
const loopback = "127.0.0.1";
const baseEnvironment = {
  PATH: process.env.PATH,
  HOME: "/work",
  TMPDIR: process.env.CODEBUN_ACCOUNT ? "/work/tmp" : "/work",
};
const accountFile = "/run/codebun-account/session.json";

async function executeCommand(
  argv,
  { prompt, input = prompt, env = baseEnvironment, cwd } = {},
) {
  const command = Bun.spawn(argv, {
    cwd,
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [code, output, errors] = await Promise.all([
    command.exited,
    new Response(command.stdout).text(),
    new Response(command.stderr).text(),
  ]);
  if (
    code !== 0 &&
    prompt !== undefined &&
    (authenticationFailure.test(errors) || authenticationFailure.test(output))
  )
    throw new CredentialRejected();
  if (code !== 0) throw new Error(`${argv[0]} failed (${code})`);
  return output;
}

async function prepareProject(files) {
  await mkdir(project);
  for (const [path, contents] of Object.entries(files)) {
    if (
      path
        .split("/")
        .some(
          (part) => !part || [".", "..", ".git"].includes(part.toLowerCase()),
        )
    )
      throw new Error("Invalid project path");
    const absolute = join(project, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, Buffer.from(contents, "base64"), { flag: "wx" });
  }
  await executeGit(["init", "-q"]);
  await executeGit(["add", "-f", "."]);
  await executeGit([
    "-c",
    "user.name=CodeBun",
    "-c",
    "user.email=executor@localhost",
    "commit",
    "--allow-empty",
    "-qm",
    "snapshot",
  ]);
}

function executeGit(argv, input) {
  return executeCommand(["git", ...argv], { cwd: project, input });
}

function forwardProxyConnection(client, socketPath, connections) {
  const upstream = createConnection({ path: socketPath, allowHalfOpen: true });
  connections.add(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.once("close", () => {
    connections.delete(client);
    upstream.destroy();
  });
  upstream.once("close", () => client.end());
  client.pipe(upstream).pipe(client);
}

async function startProxy(socketPath) {
  const connections = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) =>
    forwardProxyConnection(client, socketPath, connections),
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, resolve);
  });
  return {
    url: `http://${loopback}:${server.address().port}`,
    close() {
      server.close();
      for (const client of connections) client.destroy();
    },
  };
}

async function readCredential() {
  const secret = Bun.file("/run/secrets/engine-credentials");
  const credential = (await secret.exists()) && (await secret.text()).trim();
  if (!credential) throw new Error("Engine credentials are missing");
  return credential;
}

function measuredUsage(reports) {
  const totals = {};
  for (const report of reports) {
    for (const [field, amount] of Object.entries(report)) {
      if (Number.isFinite(amount) && amount >= 0)
        totals[field] = (totals[field] ?? 0) + amount;
    }
  }
  return Object.keys(totals).length ? totals : undefined;
}

function recordedUsage(tokens, costUsd) {
  return {
    inputTokens: tokens?.input_tokens,
    outputTokens: tokens?.output_tokens,
    cacheReadTokens:
      tokens?.cache_read_input_tokens ?? tokens?.cached_input_tokens,
    cacheCreationTokens: tokens?.cache_creation_input_tokens,
    costUsd,
  };
}

async function executeCodex(job, env) {
  const answerPath = "/work/answer";
  const argv = [
    "codex",
    "exec",
    "--ephemeral",
    "--json",
    "--sandbox",
    job.readOnly ? "read-only" : "workspace-write",
    "-o",
    answerPath,
  ];
  if (job.model) argv.push("--model", job.model);
  if (job.effort)
    argv.push("-c", `model_reasoning_effort=${JSON.stringify(job.effort)}`);
  const events = await executeCommand([...argv, "-"], {
    cwd: project,
    prompt: job.prompt,
    env,
  });
  const reports = [];
  for (const line of events.split("\n")) {
    try {
      const event = JSON.parse(line);
      if (event.type === "turn.completed")
        reports.push(recordedUsage(event.usage));
    } catch {}
  }
  return {
    text: await Bun.file(answerPath).text(),
    usage: measuredUsage(reports),
  };
}

async function executeClaude(job, env) {
  const argv = [
    "claude",
    "--print",
    ...(env.ANTHROPIC_API_KEY ? ["--bare"] : []),
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--permission-prompts",
    "none",
    "--permission-mode",
    job.readOnly ? "plan" : "acceptEdits",
    "--tools",
    job.readOnly ? "Read,Glob,Grep" : "Read,Glob,Grep,Edit,Write,Bash",
    ...(job.readOnly ? [] : ["--allowedTools", "Bash"]),
  ];
  if (job.model) argv.push("--model", job.model);
  if (job.effort) argv.push("--effort", job.effort);
  const output = await executeCommand(argv, {
    cwd: project,
    prompt: job.prompt,
    env,
  });
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    return { text: output.trimEnd() };
  }
  if (report?.is_error === true) throw new Error("Claude reported an error");
  if (typeof report?.result !== "string") return { text: output.trimEnd() };
  return {
    text: report.result,
    usage: measuredUsage([recordedUsage(report.usage, report.total_cost_usd)]),
  };
}

function openCodeConfiguration(isReadOnly) {
  const actions = isReadOnly
    ? ["read", "glob", "grep"]
    : ["read", "glob", "grep", "edit"];
  return JSON.stringify({
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...actions.map((action) => ({ action, resource: "*", effect: "allow" })),
    ],
  });
}

function parseOpenCodeOutput(output) {
  const parts = [];
  const reports = [];
  for (const line of output.trim().split("\n").filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === "error" && structuredAuthenticationFailure.test(line))
      throw new CredentialRejected();
    if (event.type === "error") throw new Error("OpenCode reported an error");
    if (event.type === "step_finish" && event.part?.tokens) {
      const tokens = event.part.tokens;
      reports.push({
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cache?.read,
        cacheCreationTokens: tokens.cache?.write,
        costUsd: event.part.cost,
      });
    }
    if (event.type === "text" && typeof event.part?.text === "string")
      parts.push(event.part.text);
  }
  return { text: parts.join("").trimEnd(), usage: measuredUsage(reports) };
}

async function executeOpenCode(job, env) {
  if (!/^opencode\/[^\s]+$/.test(job.model ?? ""))
    throw new Error("OpenCode requires an explicit opencode/<model> model");
  const output = await executeCommand(
    [
      "opencode",
      "run",
      "--standalone",
      "--format",
      "json",
      "--model",
      job.model,
    ],
    {
      cwd: project,
      prompt: job.prompt,
      env: {
        ...env,
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_CONFIG_CONTENT: openCodeConfiguration(job.readOnly),
      },
    },
  );
  return parseOpenCodeOutput(output);
}

const imageEngines = new Map([
  [
    "codex",
    {
      credentialName: "CODEX_API_KEY",
      execute: executeCodex,
      login: ["codex", "login", "--device-auth"],
      path: "/work/.codex/auth.json",
    },
  ],
  [
    "claude",
    {
      credentialName: "ANTHROPIC_API_KEY",
      execute: executeClaude,
      login: ["claude", "auth", "login"],
      path: "/work/.claude/.credentials.json",
    },
  ],
  [
    "opencode",
    {
      credentialName: "OPENCODE_API_KEY",
      execute: executeOpenCode,
      login: ["opencode", "auth", "login", "opencode", "--standalone"],
    },
  ],
]);

async function restoreAccount(engine, env) {
  const saved = await readFile(accountFile, "utf8");
  const { credentials, oauthAccount } = JSON.parse(saved);
  if (engine.path) {
    await mkdir(dirname(engine.path), { recursive: true });
    await writeFile(engine.path, JSON.stringify(credentials), { mode: 0o600 });
    if (oauthAccount)
      await writeFile("/work/.claude.json", JSON.stringify({ oauthAccount }), {
        mode: 0o600,
      });
  } else {
    await executeCommand(["opencode", "auth", "import", "--standalone"], {
      env,
      prompt: JSON.stringify(credentials),
    });
  }
  return saved;
}

async function storeAccount(engine, env, previous) {
  const contents = engine.path
    ? await readFile(engine.path, "utf8")
    : await executeCommand(
        ["opencode", "auth", "export", "opencode", "--standalone"],
        { env },
      );
  const credentials = JSON.parse(contents);
  if (!credentials || !Object.keys(credentials).length)
    throw new Error("Sign-in incomplete");
  const oauthAccount =
    engine === imageEngines.get("claude")
      ? (
          await Bun.file("/work/.claude.json")
            .json()
            .catch(() => ({}))
        ).oauthAccount
      : undefined;
  const saved = JSON.stringify({ credentials, oauthAccount });
  if (
    previous &&
    (saved === previous || (await readFile(accountFile, "utf8")) !== previous)
  )
    return;
  const temporary = `${accountFile}.${crypto.randomUUID()}`;
  await writeFile(temporary, saved, { flag: "wx", mode: 0o600 });
  await rename(temporary, accountFile);
}

function providerEnvironment(proxy) {
  const env = { ...baseEnvironment, OPENCODE_DISABLE_MODELS_FETCH: "1" };
  if (proxy) {
    env.HTTP_PROXY = env.http_proxy = proxy.url;
    env.HTTPS_PROXY = env.https_proxy = proxy.url;
    env.NO_PROXY = env.no_proxy = loopback;
  }
  return env;
}

async function signIn(name) {
  const engine = imageEngines.get(name);
  if (
    !engine ||
    process.env.CODEBUN_ACCOUNT !== name ||
    !process.env.CODEBUN_EGRESS_SOCKET
  )
    throw new Error("Invalid sign-in environment");
  const proxy = await startProxy(process.env.CODEBUN_EGRESS_SOCKET);
  try {
    const env = { ...providerEnvironment(proxy), TERM: "xterm-256color" };
    const login = Bun.spawn(engine.login, {
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await login.exited;
    let failure;
    try {
      await storeAccount(engine, env);
    } catch (error) {
      failure = error;
    }
    if (code !== 0) throw new Error("Sign-in failed");
    if (failure) throw failure;
  } finally {
    proxy.close();
  }
}

async function verifyRestrictedNetwork(socketPath) {
  if (!socketPath) throw new Error("Missing network gateway");
  const proxy = await startProxy(socketPath);
  try {
    await new Promise((resolve, reject) => {
      const client = createConnection({
        host: loopback,
        port: Number(new URL(proxy.url).port),
      });
      const timeoutMs = 5000;
      let response = "";
      client.setTimeout(timeoutMs, () =>
        client.destroy(new Error("Gateway timeout")),
      );
      client.on("error", reject);
      client.on("connect", () =>
        client.write("CONNECT probe.invalid:443 HTTP/1.1\r\n\r\n"),
      );
      client.on("data", (chunk) => {
        response += chunk.toString();
      });
      client.on("close", () => {
        if (response.startsWith("HTTP/1.1 403 ")) resolve();
        else reject(new Error("Gateway verification failed"));
      });
    });
  } finally {
    proxy.close();
  }
}

const virtualDisplay = ":99";
const displayStartupTimeoutMs = 3000;
const projectEventLimit = 90;
const fileActions = new Map([
  ["OPEN", ["Read", "36"]],
  ["CLOSE_WRITE", ["Write", "32"]],
  ["CREATE", ["Create", "32"]],
  ["DELETE", ["Delete", "31"]],
  ["MOVED_FROM", ["Move from", "33"]],
  ["MOVED_TO", ["Move to", "33"]],
]);

function openActivityTerminal(env, engine) {
  return Bun.spawn(
    [
      "xterm",
      "-geometry",
      "120x38+0+0",
      "-fa",
      "DejaVu Sans Mono",
      "-fs",
      "11",
      "-bg",
      "#101820",
      "-fg",
      "#d6e3ee",
      "-b",
      "16",
      "-bw",
      "0",
      "-xrm",
      "XTerm*allowWindowOps:false",
      "-e",
      process.execPath,
      import.meta.path,
      "--activity",
      engine,
    ],
    { env, cwd: project, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
}

async function startDesktop(engine) {
  const env = { ...baseEnvironment, DISPLAY: virtualDisplay, LANG: "C.UTF-8" };
  const display = Bun.spawn(
    [
      "Xvfb",
      virtualDisplay,
      "-displayfd",
      "1",
      "-screen",
      "0",
      "1024x640x24",
      "-nolisten",
      "tcp",
      "-noreset",
    ],
    { env, cwd: project, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const timeout = setTimeout(() => display.kill(), displayStartupTimeoutMs);
  try {
    const ready = await display.stdout.getReader().read();
    if (ready.done) return;
    const terminal = openActivityTerminal(env, engine);
    return () => {
      terminal.kill();
      display.kill();
    };
  } catch {
    display.kill();
  } finally {
    clearTimeout(timeout);
  }
}

function printFileEvent(line) {
  const separator = line.indexOf(" ");
  const event = line.slice(0, separator);
  if (event.includes("ISDIR")) return;
  const action = fileActions.get(event.split(",")[0]);
  if (!action) return;
  const [label, color] = action;
  const path = line
    .slice(separator + 1)
    .replace(/^\.\//, "")
    .replace(/[\p{C}]/gu, "")
    .slice(0, projectEventLimit);
  const clock = new Date().toISOString().slice(11, 19);
  console.log(
    `\x1b[90m${clock}\x1b[0m   \x1b[${color}m${label.padEnd(10)}\x1b[0m ${path}`,
  );
}

async function showProjectActivity(engine) {
  console.log(
    "\x1b[?25l\x1b[1;36mCodeBun   /   " +
      engine +
      "\x1b[0m   " +
      project +
      "\n",
  );
  const monitor = Bun.spawn(
    [
      "inotifywait",
      "--monitor",
      "--recursive",
      "--quiet",
      "--event",
      "open,close_write,create,delete,moved_to,moved_from",
      "--exclude",
      "(^|/)(\\.git|node_modules)(/|$)",
      "--format",
      "%e %w%f",
      ".",
    ],
    { cwd: project, stdout: "pipe", stderr: "ignore" },
  );
  const { createInterface } = await import("node:readline");
  const { Readable } = await import("node:stream");
  const lines = createInterface({ input: Readable.fromWeb(monitor.stdout) });
  for await (const line of lines) printFileEvent(line);
}

async function executeWithDesktop(job, engine, env) {
  const closeDesktop = await startDesktop(job.engine).catch(() => undefined);
  if (!closeDesktop) return engine.execute(job, env);
  const guidance =
    "The user can watch this isolated display. For local static HTML previews, use netsurf-gtk on DISPLAY=:99 when shell access is available. Keep secrets off screen.";
  const prompt = [guidance, job.prompt].join("\n\n");
  try {
    return await engine.execute(
      { ...job, prompt },
      { ...env, DISPLAY: virtualDisplay },
    );
  } finally {
    closeDesktop();
  }
}

async function prepareRecipe(recipe, env) {
  if (!recipe) return;
  for (const tool of recipe.tools)
    if (!Bun.which(tool)) throw new Error("Missing tool: " + tool);
  for (const command of recipe.prepare)
    await executeCommand(command, { cwd: project, env });
}

function verificationCommands(job, reply) {
  const { verify } = job.recipe;
  if (!job.completion || reply.patch) return verify;
  try {
    const envelope = JSON.parse(reply.text);
    if (
      envelope?.codebun === job.completion.nonce &&
      envelope.request?.action === "complete"
    )
      return verify.concat(job.completion.checks);
  } catch {}
  return verify;
}

async function passesVerification(command, env) {
  try {
    const child = Bun.spawn(command, {
      cwd: project,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

async function verifyRecipe(commands, env) {
  const checks = [];
  for (const command of commands) {
    const passed = await passesVerification(command, env);
    checks.push({
      command: command.join(" "),
      kind: "custom",
      origin: "remote",
      passed,
    });
  }
  return checks;
}

async function executeJob(job) {
  const engine = imageEngines.get(job.engine);
  if (!engine) throw new Error("Unsupported agent engine");
  if (job.healthCheck === true) {
    await Promise.all([
      executeCommand([job.engine, "--version"]),
      executeCommand(["git", "--version"]),
    ]);
    if (job.limits?.internet)
      await verifyRestrictedNetwork(process.env.CODEBUN_EGRESS_SOCKET);
    return { text: "codebun-ready" };
  }

  if (!job.limits.credentials)
    throw new Error("Engine credentials are not allowed");
  const account = process.env.CODEBUN_ACCOUNT;
  if (account && account !== job.engine) throw new Error("Account mismatch");
  const socketPath = process.env.CODEBUN_EGRESS_SOCKET;
  const proxy = socketPath && (await startProxy(socketPath));
  try {
    const recipeEnvironment = providerEnvironment(proxy);
    const env = { ...recipeEnvironment };
    const previous = account && (await restoreAccount(engine, env));
    if (!account) env[engine.credentialName] = await readCredential();
    await prepareProject(job.files);
    const snapshotCommit = (await executeGit(["rev-parse", "HEAD"])).trim();
    if (!job.readOnly) await prepareRecipe(job.recipe, recipeEnvironment);
    const baseline = job.readOnly
      ? undefined
      : await recordProjectBaseline(job.files, snapshotCommit);
    let reply;
    let failure;
    try {
      const { text, usage } = job.live
        ? await executeWithDesktop(job, engine, env)
        : await engine.execute(job, env);
      reply = job.readOnly
        ? { text }
        : { text, patch: await collectProjectPatch(baseline) };
      if (usage) reply.usage = usage;
      if (job.recipe && !job.readOnly)
        reply.checks = await verifyRecipe(
          verificationCommands(job, reply),
          recipeEnvironment,
        );
    } catch (error) {
      failure = error;
    }
    if (account) {
      try {
        await storeAccount(engine, env, previous);
      } catch (error) {
        if (!failure) failure = error;
      }
    }
    if (failure instanceof CredentialRejected)
      process.exit(CREDENTIAL_REJECTED);
    if (failure) throw failure;
    return reply;
  } finally {
    if (proxy) proxy.close();
  }
}

const attachmentsDirectory = ".codebun-attachments";
const absentMode = "000000";
const undecodableCharacter = "\uFFFD";
const pathsFromInput = ["--pathspec-from-file=-", "--pathspec-file-nul"];

function isAttachment(path) {
  return (
    path === attachmentsDirectory || path.startsWith(attachmentsDirectory + "/")
  );
}

function listPaths(paths) {
  return paths.map((path) => path + "\0").join("");
}

function isFileOrLink(absolute) {
  try {
    return !lstatSync(absolute).isDirectory();
  } catch {
    return false;
  }
}

async function stageProject(snapshotPaths) {
  await executeGit(["add", "-A"]);
  const present = snapshotPaths.filter((path) =>
    isFileOrLink(join(project, path)),
  );
  if (present.length)
    await executeGit(
      ["--literal-pathspecs", "add", "--force", ...pathsFromInput],
      listPaths(present),
    );
  return (await executeGit(["write-tree"])).trim();
}

async function recordProjectBaseline(files, snapshotCommit) {
  const snapshotPaths = Object.keys(files);
  return {
    snapshotPaths,
    snapshotCommit,
    preparedTree: await stageProject(snapshotPaths),
  };
}

async function readTreeChanges(fromTree, toTree) {
  const listing = await executeGit([
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    fromTree,
    toTree,
  ]);
  const fields = listing.split("\0");
  const changes = new Map();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [modeBefore, modeAfter, idBefore, idAfter] = fields[index]
      .slice(1)
      .split(" ");
    changes.set(fields[index + 1], {
      before: { mode: modeBefore, id: idBefore },
      after: { mode: modeAfter, id: idAfter },
    });
  }
  return changes;
}

async function replaceIndexEntries(tree, entriesByPath) {
  await executeGit(["read-tree", tree]);
  if (!entriesByPath.size) return;
  const entries = [...entriesByPath].map(
    ([path, { mode, id }]) => `${mode} ${id}\t${path}\0`,
  );
  await executeGit(["update-index", "-z", "--index-info"], entries.join(""));
}

async function exposeEditsAsUnstaged(baseline, agentChanges, delivered) {
  const entriesBeforeEdits = new Map(
    [...agentChanges].map(([path, change]) => [
      path,
      delivered.get(path)?.before ?? change.after,
    ]),
  );
  await replaceIndexEntries(baseline.preparedTree, entriesBeforeEdits);
  const tree = (await executeGit(["write-tree"])).trim();
  const commit = await executeGit([
    "-c",
    "user.name=CodeBun",
    "-c",
    "user.email=executor@localhost",
    "commit-tree",
    tree,
    "-p",
    baseline.snapshotCommit,
    "-m",
    "baseline",
  ]);
  await executeGit(["update-ref", "HEAD", commit.trim()]);
  const added = [...delivered]
    .filter(
      ([, change]) =>
        change.before.mode === absentMode && change.after.mode !== absentMode,
    )
    .map(([path]) => path);
  if (added.length)
    await executeGit(
      [
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--force",
        ...pathsFromInput,
      ],
      listPaths(added),
    );
}

async function readDeliveredPatch(snapshotCommit) {
  const readPatch = () =>
    executeGit([
      "diff",
      "--cached",
      "--binary",
      "--no-renames",
      snapshotCommit,
    ]);
  const patch = await readPatch();
  if (!patch.includes(undecodableCharacter)) return patch;
  const attributes = join(project, ".git", "info", "attributes");
  const configured = await readFile(attributes, "utf8").catch(() => undefined);
  await mkdir(dirname(attributes), { recursive: true });
  await writeFile(attributes, `${configured ?? ""}\n* -diff\n`);
  try {
    return await readPatch();
  } finally {
    if (configured === undefined) await rm(attributes, { force: true });
    else await writeFile(attributes, configured);
  }
}

async function collectProjectPatch(baseline) {
  const finalTree = await stageProject(baseline.snapshotPaths);
  const agentChanges = await readTreeChanges(baseline.preparedTree, finalTree);
  const changesSinceSnapshot = await readTreeChanges(
    baseline.snapshotCommit,
    finalTree,
  );
  const delivered = new Map();
  for (const path of agentChanges.keys()) {
    const change = changesSinceSnapshot.get(path);
    if (change && !isAttachment(path)) delivered.set(path, change);
  }
  const entriesAfterEdits = new Map(
    [...delivered].map(([path, change]) => [path, change.after]),
  );
  await replaceIndexEntries(baseline.snapshotCommit, entriesAfterEdits);
  const patch = delivered.size
    ? await readDeliveredPatch(baseline.snapshotCommit)
    : "";
  await exposeEditsAsUnstaged(baseline, agentChanges, delivered);
  return patch;
}

if (process.env.CODEBUN_ACCOUNT)
  await mkdir(baseEnvironment.TMPDIR, { recursive: true });
if (Bun.argv[2] === "--activity") {
  await showProjectActivity(Bun.argv[3]);
} else if (Bun.argv[2] === "--login") {
  await signIn(Bun.argv[3]).catch(() => {
    process.exitCode = 1;
  });
} else {
  const job = JSON.parse(await Bun.stdin.text());
  console.log(JSON.stringify(await executeJob(job)));
}
