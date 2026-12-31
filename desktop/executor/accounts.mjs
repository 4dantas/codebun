import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { executeCommand } from "./commands.mjs";
import { imageEngines } from "./engines.mjs";
import { startProxy, providerEnvironment } from "./gateway.mjs";

const accountFile = "/run/codebun-account/session.json";

export async function readCredential() {
  const secret = Bun.file("/run/secrets/engine-credentials");
  const credential = (await secret.exists()) && (await secret.text()).trim();
  if (!credential) throw new Error("Engine credentials are missing");
  return credential;
}

export async function restoreAccount(engine, env) {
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

export async function storeAccount(engine, env, previous) {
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

export async function signIn(name) {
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
