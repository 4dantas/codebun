import { createHash } from "node:crypto";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeAtomic } from "../mcp/write-atomic";

const freshnessMs = 24 * 60 * 60 * 1000;
const retryDelayMs = 60_000;
const maxCacheEntries = 128;
const maxEntryBytes = 2 * 1024 * 1024;
const filePattern = /^[0-9a-f]{64}\.json$/;

async function prune(directory: string) {
  const names = (await readdir(directory)).filter((name) => filePattern.test(name));
  if (names.length <= maxCacheEntries) return;
  const entries = await Promise.all(
    names.map(async (name) => {
      const file = join(directory, name);
      return { file, modified: (await stat(file)).mtimeMs };
    }),
  );
  const oldest = entries.sort((left, right) => left.modified - right.modified).slice(0, -maxCacheEntries);
  await Promise.all(oldest.map(({ file }) => unlink(file)));
}

interface CachedResource<Resource> {
  content: Resource;
  stale: boolean;
}

export class MetadataCache<Resource> {
  private readonly pending = new Map<string, Promise<CachedResource<Resource>>>();
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly directory: string,
    private readonly schema: z.ZodType<Resource>,
    private readonly fetchResource: (source: string) => Promise<Resource>,
  ) {}

  read(source: string, retry = false) {
    const key = source.toLowerCase();
    const active = this.pending.get(key);
    if (active) return active;
    const request = this.load(key, source, retry).finally(() => this.pending.delete(key));
    this.pending.set(key, request);
    return request;
  }

  private async cached(file: string) {
    try {
      if ((await stat(file)).size > maxEntryBytes) return;
      const record = JSON.parse(await readFile(file, "utf8"));
      if (!Number.isFinite(record?.savedAt) || record.savedAt > Date.now()) return;
      return { content: this.schema.parse(record.content), savedAt: Number(record.savedAt) };
    } catch {
      return;
    }
  }

  private async persist(file: string, content: Resource) {
    const serialized = JSON.stringify({ content, savedAt: Date.now() });
    if (Buffer.byteLength(serialized) > maxEntryBytes) return;
    await writeAtomic(file, serialized);
    await prune(this.directory);
  }

  private async load(key: string, source: string, retry: boolean): Promise<CachedResource<Resource>> {
    const file = join(this.directory, createHash("sha256").update(key).digest("hex") + ".json");
    const saved = await this.cached(file);
    if (saved && Date.now() - saved.savedAt < freshnessMs) return { content: saved.content, stale: false };
    if (!retry && (this.failures.get(key) ?? 0) > Date.now()) {
      if (saved) return { content: saved.content, stale: true };
      throw new Error("GitHub unavailable");
    }
    try {
      const content = this.schema.parse(await this.fetchResource(source));
      this.failures.delete(key);
      await this.persist(file, content).catch(() => {});
      return { content, stale: false };
    } catch (error) {
      this.failures.set(key, Date.now() + retryDelayMs);
      if (this.failures.size > maxCacheEntries) this.failures.delete(this.failures.keys().next().value!);
      if (!saved) throw error;
      return { content: saved.content, stale: true };
    }
  }
}
