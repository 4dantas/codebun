import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "../../tests/helpers";
import type { Conversation } from "../../src/domain/types";
import { Store } from "../../src/adapters/storage/store";
import { searchSessions, searchText, textLimits } from "../src/host/workspace/search";

async function project(folder: string) {
  await mkdir(join(folder, "src"));
  await writeFile(
    join(folder, "src/cart.ts"),
    "const Total = 1;\n  return total + 2;\nexport {};\n",
  );
  await writeFile(join(folder, "-dash.md"), "the --total flag\n");
  await writeFile(join(folder, "ignored.txt"), "total\n");
  await writeFile(join(folder, "image.bin"), "total\0\x01\x02");
  await writeFile(
    join(folder, "many.txt"),
    `${"x".repeat(3000)}needle${"y".repeat(3000)}\n${"needle\n".repeat(8)}`,
  );
}
const lines = (found: { path: string; line: number }[]) =>
  found.map((match) => `${match.path}:${match.line}`).sort();

for (const engine of ["rg", "git", "walk"] as const)
  test.skipIf(engine === "rg" && !Bun.which("rg"))(
    `searchText with ${engine}: literal, smart case, bounded, no binary or ignored file`,
    async () => {
      const harness = await fixture();
      try {
        await project(harness.repo);
        const matches = await searchText(harness.repo, "total", {
          only: [engine],
        });
        expect(lines(matches)).toEqual([
          "-dash.md:1",
          "src/cart.ts:1",
          "src/cart.ts:2",
        ]);
        expect(matches.find((match) => match.line === 2)).toEqual({
          path: "src/cart.ts",
          line: 2,
          column: 10,
          text: "return total + 2;",
        });
        expect(
          lines(await searchText(harness.repo, "Total", { only: [engine] })),
        ).toEqual(["src/cart.ts:1"]);
        expect(
          lines(await searchText(harness.repo, "--total", { only: [engine] })),
        ).toEqual(["-dash.md:1"]);
        expect(
          await searchText(harness.repo, "tot.l", { only: [engine] }),
        ).toEqual([]);

        const many = await searchText(harness.repo, "needle", {
          only: [engine],
        });
        expect(many).toHaveLength(textLimits.maxResultsPerFile);
        expect(many[0]).toMatchObject({
          path: "many.txt",
          line: 1,
          column: 3001,
        });
        expect(many[0]!.text).toHaveLength(textLimits.maxLineLength);
        expect(many[0]!.text).toContain("needle");
      } finally {
        await harness.cleanup();
      }
    },
  );

test("Text search falls back to file traversal outside Git and rejects invalid queries", async () => {
  const folder = await mkdtemp(join(tmpdir(), "codebun-search-"));
  try {
    await project(folder);
    expect(
      lines(await searchText(folder, "total", { only: ["git", "walk"] })),
    ).toEqual([
      "-dash.md:1",
      "ignored.txt:1",
      "src/cart.ts:1",
      "src/cart.ts:2",
    ]);
    expect(await searchText(folder, "t")).toEqual([]);
    expect(await searchText(folder, "to\ntal")).toEqual([]);
    expect(await searchText(folder, undefined)).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

for (const engine of ["rg", "walk"] as const)
  test.skipIf(engine === "rg" && !Bun.which("rg"))(
    `searchText with ${engine}: regular expressions, match case and a bad pattern`,
    async () => {
      const harness = await fixture();
      try {
        await project(harness.repo);
        const only = { only: [engine] };
        expect(
          await searchText(harness.repo, "ret\\w+ to.al", {
            ...only,
            regex: true,
          }),
        ).toEqual([
          {
            path: "src/cart.ts",
            line: 2,
            column: 3,
            text: "return total + 2;",
          },
        ]);
        expect(
          lines(
            await searchText(harness.repo, "^const\\s+total", {
              ...only,
              regex: true,
            }),
          ),
        ).toEqual(["src/cart.ts:1"]);
        expect(
          await searchText(harness.repo, "^const\\s+total", {
            ...only,
            regex: true,
            matchCase: true,
          }),
        ).toEqual([]);
        expect(
          lines(
            await searchText(harness.repo, "total", {
              ...only,
              matchCase: true,
            }),
          ),
        ).toEqual(["-dash.md:1", "src/cart.ts:2"]);
        await expect(
          searchText(harness.repo, "(total", { ...only, regex: true }),
        ).rejects.toThrow(/regex|regular expression/i);
        await expect(
          searchText([harness.repo], "(total", { ...only, regex: true }),
        ).rejects.toThrow(/regex|regular expression/i);
        expect(await searchText(harness.repo, "(total", only)).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    },
  );

test("searchSessions finds this workspace's conversations by title and by message text", async () => {
  const folder = await mkdtemp(join(tmpdir(), "codebun-search-"));
  const store = new Store(join(folder, "db"));
  try {
    const save = (
      id: string,
      workspace: string,
      title: string,
      ...texts: string[]
    ) => {
      store.saveConversation({
        id,
        title,
        workspace: { id: workspace },
        createdAt: `2026-01-0${id}`,
      } as Conversation);
      for (const text of texts) store.addMessage(id, "main", "assistant", text);
    };
    save(
      "1",
      "w",
      "Paginação de pedidos",
      `${"intro ".repeat(40)}the Coupon\nceiling was negative`,
    );
    save("2", "w", "Cupom negativo", "nothing here");
    save("3", "w", "Cupons e coupon", "hello");
    save("4", "other", "coupon elsewhere", "coupon");
    save("5", "w", "ÁRVORE de pastas", "hello");
    expect(searchSessions(store, "w", "árvore")).toEqual([
      {
        id: "5",
        title: "ÁRVORE de pastas",
        snippet: undefined,
        at: "2026-01-05",
      },
    ]);
    expect(searchSessions(store, "w", "coupon")).toEqual([
      {
        id: "3",
        title: "Cupons e coupon",
        snippet: undefined,
        at: "2026-01-03",
      },
      {
        id: "1",
        title: "Paginação de pedidos",
        snippet:
          "intro intro intro intro intro intro the Coupon ceiling was negative",
        at: "2026-01-01",
      },
    ]);
    expect(searchSessions(store, "w", "c")).toEqual([]);
    expect(searchSessions(store, "w", "zzz")).toEqual([]);
  } finally {
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("One storage query returns the same session matches as scanning individual transcripts", async () => {
  const folder = await mkdtemp(join(tmpdir(), "codebun-search-"));
  const store = new Store(join(folder, "db"));
  try {
    const words = [
      "Ação",
      "AÇÃO",
      "ação",
      "100%",
      "a_b",
      "it's",
      'x"y',
      "Straße",
      "ÉCOLE",
      "école",
      "plain",
    ];
    let seed = 7;
    const pick = <T>(list: T[]) =>
      list[(seed = (seed * 48271) % 2147483647) % list.length]!;
    for (let n = 0; n < 260; n++) {
      const workspace = n % 13 === 0 ? "other" : "w";
      const id = `c${n}`;
      store.saveConversation({
        id,
        title: `${pick(words)} ${n}`,
        workspace: { id: workspace },
        createdAt: `t${n}`,
      } as Conversation);
      for (let m = 0; m < 4; m++)
        store.addMessage(
          id,
          "main",
          pick(["user", "assistant", "reasoning", "activity"]),
          `${"pad ".repeat(m * 20)}${pick(words)} ${m}`,
        );
    }
    const before = (query: string) => {
      const typed = query.trim().toLowerCase();
      if (typed.length < 2) return [];
      const matches = store
        .conversations("w")
        .slice(0, 200)
        .flatMap((session) => {
          const inTitle = session.title.toLowerCase().includes(typed);
          const hit = store.search(session.id, typed)[0];
          if (!inTitle && !hit) return [];
          const at = hit ? hit.text.toLowerCase().indexOf(typed) : 0;
          const snippet =
            hit &&
            hit.text
              .slice(Math.max(0, at - 40), at + 120)
              .replace(/\s+/g, " ")
              .trim();
          return [
            {
              inTitle,
              id: session.id,
              title: session.title,
              snippet,
              at: session.createdAt,
            },
          ];
        });
      return matches
        .sort((a, b) => Number(b.inTitle) - Number(a.inTitle))
        .slice(0, 20)
        .map(({ inTitle: _, ...s }) => s);
    };
    const original = store.db.query.bind(store.db);
    let queries = 0;
    let actualSql = "";
    store.db.query = ((sql: string) => {
      queries++;
      actualSql = sql;
      return original(sql);
    }) as typeof store.db.query;
    for (const query of [
      ...words,
      "ão",
      "Ç",
      "%",
      "_",
      "'",
      "pad",
      " plain ",
      "12",
      "zzz",
    ]) {
      const expected = before(query);
      queries = 0;
      expect(searchSessions(store, "w", query)).toEqual(expected);
      expect(queries).toBe(query.trim().length < 2 ? 0 : 1);
    }
    expect(searchSessions(store, "w", "pad")).toHaveLength(20);
    expect(
      searchSessions(store, "w", "plain").every(
        (session) => Number(session.id.slice(1)) % 13,
      ),
    ).toBe(true);
    store.db.query = original;
    const plan = store.db
      .query(`EXPLAIN QUERY PLAN ${actualSql}`)
      .all("w", "plain", 200) as { detail: string }[];
    expect(
      plan.some((row) =>
        row.detail.includes(
          "SEARCH messages USING INDEX messages_conversation",
        ),
      ),
    ).toBe(true);
  } finally {
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});
