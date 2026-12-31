const authenticationFailure =
  /invalid[_ ](?:x-)?api[_ -]key|incorrect api key|authentication_error|(?:^|\r?\n)\s*(?:error[:\s]+)?401\s+unauthorized\b/i;
export const structuredAuthenticationFailure =
  /invalid[_ ](?:x-)?api[_ -]key|incorrect api key|authentication_error|401 unauthorized/i;

export class CredentialRejected extends Error {}

export const project = "/work/project";
export const loopback = "127.0.0.1";
export const baseEnvironment = {
  PATH: process.env.PATH,
  HOME: "/work",
  TMPDIR: process.env.CODEBUN_ACCOUNT ? "/work/tmp" : "/work",
};

export async function executeCommand(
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
