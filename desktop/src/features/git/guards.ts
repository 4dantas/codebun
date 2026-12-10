import { hostMessages } from "./host-i18n";
import type { HostContext } from "../api/host";
import type { Notices } from "./shared";

export const fullHashPattern = /^[a-f0-9]{40,64}$/;

export function createGuards(context: HostContext<Notices>) {
  const messages = () => hostMessages[context.locale()];
  const fail = (key: keyof typeof hostMessages.pt): never => {
    throw new Error(messages()[key]);
  };
  const requireText = (value: unknown) => {
    if (typeof value !== "string" || !value || value.includes("\0"))
      fail("invalidValue");
    return value as string;
  };
  return {
    messages,
    fail,
    requireText,
    requireConfirmation(confirmed?: boolean) {
      if (confirmed !== true) fail("confirmAction");
    },
    requireBoolean(value: unknown) {
      if (typeof value !== "boolean") fail("invalidValue");
      return value as boolean;
    },
    requireCommitHash(value: unknown) {
      const hash = requireText(value);
      if (!fullHashPattern.test(hash)) fail("invalidCommit");
      return hash;
    },
    requireStashRef(value: unknown) {
      const ref = requireText(value);
      if (!/^stash@\{\d+\}$/.test(ref)) fail("invalidStash");
      return ref;
    },
    requirePullRequestNumber(value: unknown) {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1
      )
        fail("invalidPr");
      return String(value);
    },
  };
}

export type Guards = ReturnType<typeof createGuards>;
