import type { MemoryNote } from "../../domain/memory";
import { memoryT } from "../../i18n/memory";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ensureSafeDirectory, readCapped, readIndexContext, writeAtomic } from "./directory";
import { validateMemoryText, validateNote } from "./validation";
import { listNotes, maxNotes, writeNotes } from "./note-files";
import {
  applyProposal,
  consolidationPrompt,
  maxProposalBytes,
  parseProposal,
} from "./consolidation";

interface MemoryRevision {
  id?: string;
  revision?: string;
}

export { indexLimit } from "./directory";
export { noteLimit, validateMemoryText } from "./validation";

const nowIso = () => new Date().toISOString();
const sha256OfJson = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class MemoryStore {
  constructor(readonly directory: string) {}
  private withLock<T>(run: () => T): T {
    ensureSafeDirectory(this.directory, true);
    const lock = join(this.directory, ".lock");
    mkdirSync(lock);
    try {
      return run();
    } finally {
      rmSync(lock, { recursive: true });
    }
  }
  list(): MemoryNote[] {
    return listNotes(this.directory);
  }
  context(): string {
    return readIndexContext(this.directory);
  }
  remember(
    summary: string,
    body: string,
    session: string,
    { id, revision }: MemoryRevision = {},
  ) {
    validateMemoryText(summary, body);
    return this.withLock(() => {
      const before = this.list();
      const current = id ? before.find((note) => note.id === id) : undefined;
      if (current && revision !== undefined && current.updatedAt !== revision)
        throw new Error(memoryT("changed"));
      if (id && !current) throw new Error(memoryT("missing"));
      if (!id && before.length >= maxNotes) throw new Error(memoryT("full"));
      const timestamp = new Date(
        Math.max(Date.now(), current ? Date.parse(current.updatedAt) + 1 : 0),
      ).toISOString();
      const note = {
        ...current,
        id: current?.id ?? randomUUID(),
        summary: summary.trim(),
        body,
        session: current?.session ?? session,
        createdAt: current?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      validateNote(note);
      writeNotes(this.directory, before, [
        ...before.filter((other) => other.id !== id),
        note,
      ]);
      return note;
    });
  }
  recall(query: string) {
    if (typeof query !== "string" || query.length > 1000)
      throw new Error(memoryT("invalid"));
    if (!ensureSafeDirectory(this.directory)) return [];
    return this.withLock(() => {
      const before = this.list();
      const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const found = before
        .filter((note) =>
          terms.every((term) =>
            `${note.summary}\n${note.body}`.toLocaleLowerCase().includes(term),
          ),
        )
        .slice(0, 50);
      const ids = new Set(found.map((note) => note.id));
      const timestamp = nowIso();
      const after = before.map((note) =>
        ids.has(note.id) ? { ...note, lastUsedAt: timestamp } : note,
      );
      if (found.length) writeNotes(this.directory, before, after);
      return after.filter((note) => ids.has(note.id));
    });
  }
  forget(id: string, revision?: string) {
    return this.withLock(() => {
      const before = this.list();
      if (
        revision !== undefined &&
        before.find((note) => note.id === id)?.updatedAt !== revision
      )
        throw new Error(memoryT("changed"));
      if (!before.some((note) => note.id === id))
        throw new Error(memoryT("missing"));
      writeNotes(
        this.directory,
        before,
        before.filter((note) => note.id !== id),
      );
    });
  }
  async consolidate(
    propose: (prompt: string) => Promise<string>,
    valid = () => true,
    now = Date.now(),
  ) {
    const before = this.list();
    if (!before.length) return false;
    if (Buffer.byteLength(JSON.stringify(before)) > maxProposalBytes)
      return false;
    const answer = await propose(consolidationPrompt(before, now));
    const { merged, used } = applyProposal(parseProposal(answer), before, now);
    if (!used.size) return false;
    const after = [...before.filter((note) => !used.has(note.id)), ...merged];
    return this.withLock(() => {
      if (!valid() || sha256OfJson(this.list()) !== sha256OfJson(before))
        throw new Error(memoryT("changed"));
      writeAtomic(
        this.directory,
        "checkpoint.json",
        JSON.stringify({
          before,
          after: sha256OfJson(
            after.sort((left, right) => left.id.localeCompare(right.id)),
          ),
        }),
      );
      writeNotes(this.directory, before, after);
      return true;
    });
  }
  canUndo() {
    return (
      ensureSafeDirectory(this.directory) &&
      existsSync(join(this.directory, "checkpoint.json"))
    );
  }
  undo() {
    return this.withLock(() => {
      const saved = JSON.parse(readCapped(this.directory, "checkpoint.json", 10_000_000));
      if (!Array.isArray(saved.before) || saved.before.length > maxNotes)
        throw new Error(memoryT("invalid"));
      saved.before.forEach(validateNote);
      const current = this.list();
      if (sha256OfJson(current) !== saved.after)
        throw new Error(memoryT("changed"));
      writeNotes(this.directory, current, saved.before);
      rmSync(join(this.directory, "checkpoint.json"));
    });
  }
}
