export type InputLines = AsyncIterator<string>;

export function sendReply(reply: unknown) {
  return new Promise<void>((resolve, reject) => {
    process.stdout.write(JSON.stringify(reply) + "\n", (failure) =>
      failure ? reject(failure) : resolve(),
    );
  });
}
