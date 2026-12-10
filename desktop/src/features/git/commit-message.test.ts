import { expect, test } from "bun:test";
import { cleanCommitMessage } from "./commit-message";

test.each([
  [
    '  Here is a suggested commit message:\r\n\r\n```text\r\n"fix(git): keep the index  \r\n\r\nAvoid staging unrelated edits."  \r\n```  ',
    "fix(git): keep the index\n\nAvoid staging unrelated edits.",
  ],
  [
    "**Commit message:** `feat: add commit suggestions`",
    "feat: add commit suggestions",
  ],
  [
    "Mensagem de commit:\n\n“fix: preservar o índice”",
    "fix: preservar o índice",
  ],
  ["```\nCommit message:\n```", ""],
  [
    'fix: preserve "quoted" paths\n\nKeep the filename unchanged.',
    'fix: preserve "quoted" paths\n\nKeep the filename unchanged.',
  ],
])("cleans %j", (response, expected) => {
  expect(cleanCommitMessage(response)).toBe(expected);
});
