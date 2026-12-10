import { expect, test } from "bun:test";
import { rethrowAsDiskError } from "../src/adapters/process/disk-error";
import { isProcessAlive } from "../src/adapters/process/process-liveness";

class DiskFailure extends Error {}

test("rethrowAsDiskError wraps failures and passes values through", async () => {
  expect(await rethrowAsDiskError(Promise.resolve(3), (m) => new DiskFailure(m))).toBe(3);
  const failure = await rethrowAsDiskError(Promise.reject(new Error("full")), (m) => new DiskFailure(m)).catch((e) => e);
  expect(failure).toBeInstanceOf(DiskFailure);
  expect(failure.message).toBe("full");
  const text = await rethrowAsDiskError(Promise.reject("raw"), (m) => new DiskFailure(m)).catch((e) => e);
  expect(text.message).toBe("raw");
});

test("isProcessAlive sees this process and rejects a dead pid", () => {
  expect(isProcessAlive(process.pid)).toBe(true);
  expect(isProcessAlive(2_147_483_646)).toBe(false);
});
