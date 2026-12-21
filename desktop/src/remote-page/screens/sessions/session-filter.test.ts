import { expect, test } from "bun:test";
import { maxRemoteSessionTitleLength } from "../../../contracts/remote";
import { validSessionTitle } from "./rename-session-modal";
import { listSessionsInFilter, searchSessions } from "./session-filter";

const sessions = [
  { id: "plain" },
  { id: "archived", archived: true },
  { id: "later", snoozed: true },
  { id: "archived-and-later", archived: true, snoozed: true },
  { id: "needs-you", needsYou: true },
  { id: "needs-you-but-running", needsYou: true, running: true },
  { id: "starred", starred: true },
  { id: "starred-waiting", starred: true, waiting: true },
];
const shown = (filter: "all" | "snoozed" | "archived") =>
  listSessionsInFilter(sessions, filter).map((session) => session.id);

test("the list hides archived and snoozed sessions and puts starred, then the ones that need you, first", () => {
  expect(shown("all")).toEqual([
    "starred-waiting",
    "starred",
    "needs-you",
    "plain",
    "needs-you-but-running",
  ]);
});

test("the archived filter shows every archived session and the snoozed one only those not archived, like the window", () => {
  expect(shown("archived")).toEqual(["archived", "archived-and-later"]);
  expect(shown("snoozed")).toEqual(["later"]);
});

test("a new session name is trimmed, not empty and as long as the host accepts", () => {
  expect(validSessionTitle("  Release notes  ")).toBe("Release notes");
  expect(validSessionTitle("   ")).toBeUndefined();
  expect(validSessionTitle("x".repeat(maxRemoteSessionTitleLength))).toHaveLength(maxRemoteSessionTitleLength);
  expect(validSessionTitle("x".repeat(maxRemoteSessionTitleLength + 1))).toBeUndefined();
});

test("search combines the title, project, folder and displayed agent name within the active filter", () => {
  const session = { archived: false, engine: "codex", project: "Loja", folder: "API", title: "Validação do cupom" } as const;
  const matches = [session, { ...session, archived: true }, { ...session, title: "Outro pedido" }];
  const active = listSessionsInFilter(matches, "all");
  expect(searchSessions(active, "api LOJA validacao conta", () => "Codex · Conta")).toEqual([session]);
  expect(searchSessions(active, " ", () => "Codex")).toBe(active);
});
