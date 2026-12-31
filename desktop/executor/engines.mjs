import { CredentialRejected, executeCommand, project, structuredAuthenticationFailure } from "./commands.mjs";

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

export const imageEngines = new Map([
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
