export async function rethrowAsDiskError<T, E extends Error>(
  operation: Promise<T>,
  createDiskError: (message: string) => E,
) {
  try {
    return await operation;
  } catch (error) {
    throw createDiskError(error instanceof Error ? error.message : String(error));
  }
}
