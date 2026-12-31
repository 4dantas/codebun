import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { baseEnvironment, CredentialRejected, executeCommand, project } from "./commands.mjs";
import { collectProjectPatch, executeGit, prepareProject, recordProjectBaseline } from "./project.mjs";
import { createDesktopRequests, executeWithDesktop, showProjectActivity } from "./desktop.mjs";
import { readCredential, restoreAccount, signIn, storeAccount } from "./accounts.mjs";
import { imageEngines } from "./engines.mjs";
import { providerEnvironment, startProxy, verifyRestrictedNetwork } from "./gateway.mjs";

const CREDENTIAL_REJECTED = 77;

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

async function produceReply(job, engine, { env, recipeEnvironment, baseline, desktopRequests }) {
  const { text, usage } = job.live
    ? await executeWithDesktop(job, engine, env, desktopRequests)
    : await engine.execute(job, env);
  const reply = job.readOnly
    ? { text }
    : { text, patch: await collectProjectPatch(baseline) };
  if (usage) reply.usage = usage;
  if (job.recipe && !job.readOnly)
    reply.checks = await verifyRecipe(
      verificationCommands(job, reply),
      recipeEnvironment,
    );
  return reply;
}

async function checkImageHealth(job) {
  await Promise.all([
    executeCommand([job.engine, "--version"]),
    executeCommand(["git", "--version"]),
  ]);
  if (job.limits?.internet)
    await verifyRestrictedNetwork(process.env.CODEBUN_EGRESS_SOCKET);
  return { text: "codebun-ready" };
}

async function executeWithAccount(job, engine, execution, { account, previous }) {
  let reply;
  let failure;
  try {
    reply = await produceReply(job, engine, execution);
  } catch (error) {
    failure = error;
  }
  if (account) {
    try {
      await storeAccount(engine, execution.env, previous);
    } catch (error) {
      if (!failure) failure = error;
    }
  }
  if (failure instanceof CredentialRejected)
    process.exit(CREDENTIAL_REJECTED);
  if (failure) throw failure;
  return reply;
}

async function executeJob(job, desktopRequests) {
  const engine = imageEngines.get(job.engine);
  if (!engine) throw new Error("Unsupported agent engine");
  if (job.healthCheck === true) return checkImageHealth(job);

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
    return await executeWithAccount(job, engine, { env, recipeEnvironment, baseline, desktopRequests }, { account, previous });
  } finally {
    if (proxy) proxy.close();
  }
}

async function executeLiveJob() {
  const input = Bun.spawn(["/usr/bin/cat"], {
    env: baseEnvironment,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "ignore",
  });
  const lines = createInterface({
    input: Readable.fromWeb(input.stdout),
    crlfDelay: Infinity,
  });
  const desktopRequests = createDesktopRequests();
  try {
    const payload = await new Promise((resolve) => {
      lines.once("close", () => resolve(""));
      lines.once("line", (job) => {
        lines.on("line", (request) =>
          void desktopRequests.replyToCapture(request),
        );
        resolve(job);
      });
    });
    return await executeJob(JSON.parse(payload), desktopRequests);
  } finally {
    lines.close();
    input.kill();
    await input.exited;
  }
}

if (process.env.CODEBUN_ACCOUNT)
  await mkdir(baseEnvironment.TMPDIR, { recursive: true });
if (Bun.argv[2] === "--activity") {
  await showProjectActivity(Bun.argv[3]);
} else if (Bun.argv[2] === "--login") {
  await signIn(Bun.argv[3]).catch(() => {
    process.exitCode = 1;
  });
} else if (Bun.argv[2] === "--live-stdio") {
  console.log(JSON.stringify(await executeLiveJob()));
} else {
  const job = JSON.parse(await Bun.stdin.text());
  console.log(JSON.stringify(await executeJob(job)));
}
