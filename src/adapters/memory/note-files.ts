import type { MemoryNote } from "../../domain/memory";
import { memoryT } from "../../i18n/memory";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureSafeDirectory, readCapped, writeAtomic } from "./directory";
import { idPattern, noteLimit, validateNote } from "./validation";

export const maxNotes = 500;
const indexHeader = "# CodeBun memory\n\n";

function readNote(directory: string, name: string): MemoryNote {
  const text = readCapped(directory, name, noteLimit + 4096);
  const headerEnd = text.indexOf("\n");
  if (!text.startsWith("<!-- ") || !text.slice(0, headerEnd).endsWith(" -->"))
    throw new Error(memoryT("invalid"));
  const note = {
    ...JSON.parse(text.slice(5, headerEnd - 4)),
    body: text.slice(headerEnd + 1),
  };
  validateNote(note);
  if (name !== `${note.id}.md`) throw new Error(memoryT("invalid"));
  return note;
}

export function listNotes(directory: string): MemoryNote[] {
  if (!ensureSafeDirectory(directory)) return [];
  const files = readdirSync(directory).filter(
    (name) => idPattern.test(name.slice(0, -3)) && name.endsWith(".md"),
  );
  if (files.length > maxNotes) throw new Error(memoryT("full"));
  return files.sort().map((name) => readNote(directory, name));
}

function renderIndex(notes: MemoryNote[]) {
  let text = indexHeader;
  for (const note of [...notes].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  )) {
    const line = `- ${note.createdAt.slice(0, 10)} · ${JSON.stringify(note.summary)} · session ${JSON.stringify(note.session)} · ${note.id}.md\n`;
    text += line;
  }
  return text;
}

export function writeNotes(
  directory: string,
  before: MemoryNote[],
  after: MemoryNote[],
) {
  const write = (notes: MemoryNote[]) => {
    for (const note of notes) {
      validateNote(note);
      const { body, ...metadata } = note;
      writeAtomic(
        directory,
        `${note.id}.md`,
        `<!-- ${JSON.stringify(metadata)} -->\n${body}`,
      );
    }
    for (const note of [...before, ...after])
      if (!notes.some((next) => next.id === note.id))
        rmSync(join(directory, `${note.id}.md`), { force: true });
    writeAtomic(directory, "MEMORY.md", renderIndex(notes));
  };
  try {
    write(after);
  } catch (error) {
    write(before);
    throw error;
  }
}
