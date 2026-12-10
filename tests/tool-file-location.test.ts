import { expect, test } from "bun:test";
import {
  describeAcpTool,
  describeClaudeTool,
  describeCodexItem,
  fileLocation,
} from "../src/adapters/engines/tool-activity";

test("reads and edits carry the file and the line on every engine", () => {
  expect(
    describeAcpTool({ kind: "read", title: "Read", locations: [{ path: "/p/a.ts", line: 12 }] }),
  ).toMatchObject({ kind: "read", path: "/p/a.ts", line: 12 });
  expect(describeClaudeTool("Read", { file_path: "/p/a.ts", offset: 40 })).toMatchObject({ path: "/p/a.ts", line: 40 });
  expect(describeClaudeTool("Edit", { file_path: "/p/a.ts" })).toMatchObject({ path: "/p/a.ts" });
  expect(describeCodexItem({ type: "fileChange", changes: [{ path: "/p/b.ts", diff: "@@ -3,2 +7,4 @@\n x" }] }))
    .toMatchObject({ path: "/p/b.ts", line: 7 });
  expect(describeCodexItem({ type: "commandExecution", command: "cat c", commandActions: [{ type: "read", path: "/p/c" }] }))
    .toMatchObject({ path: "/p/c" });
  expect(describeAcpTool({ kind: "search", title: "grep", locations: [{ path: "/p" }] })).not.toHaveProperty("path");
  expect(fileLocation("/p/a", 0)).toEqual({ path: "/p/a" });
  expect(fileLocation(undefined, 3)).toEqual({});
});
