import { spyOn } from "bun:test";

export function mockSystemSecrets() {
  const credentials = new Map<string, string>();
  const write = spyOn(Bun.secrets, "set").mockImplementation(async (entry) => {
    if (entry.persist !== "local") throw new Error("Non-local persistence");
    credentials.set(entry.service + "/" + entry.name, entry.value);
  });
  const read = spyOn(Bun.secrets, "get").mockImplementation(
    async (entry) => credentials.get(entry.service + "/" + entry.name) ?? null,
  );
  const remove = spyOn(Bun.secrets, "delete").mockImplementation(async (entry) =>
    credentials.delete(entry.service + "/" + entry.name),
  );
  return {
    credentials,
    write,
    read,
    remove,
    [Symbol.dispose]() {
      write.mockRestore();
      read.mockRestore();
      remove.mockRestore();
    },
  };
}
