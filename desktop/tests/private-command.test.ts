import { test, expect } from "bun:test";
import { privateSshInvocation } from "../src/host/machines/private-command";

test("private SSH commands quote every argument and reject relative directories", () => {
  expect(privateSshInvocation(["example", "a b", "a'b", "$(date)", ""], "/tmp/a b")).toBe(
    "CDPATH='' cd '/tmp/a b' && exec 'example' 'a b' 'a'\\''b' '$(date)' ''",
  );
  expect(() => privateSshInvocation(["example"], "-")).toThrow();
});
