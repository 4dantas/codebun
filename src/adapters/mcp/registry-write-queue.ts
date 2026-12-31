export function createRegistryWriteQueue() {
  const pendingWrites = new Map<string, Promise<void>>();

  return async function serializeWrite<Outcome>(
    key: string,
    write: () => Promise<Outcome>,
  ): Promise<Outcome> {
    const pending = (pendingWrites.get(key) ?? Promise.resolve()).then(write);
    const completed = pending.then(
      () => {},
      () => {},
    );
    pendingWrites.set(key, completed);
    try {
      return await pending;
    } finally {
      if (pendingWrites.get(key) === completed) pendingWrites.delete(key);
    }
  };
}
