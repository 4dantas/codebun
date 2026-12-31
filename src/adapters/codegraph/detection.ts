import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { executableFingerprint } from "../engines/executable-fingerprint";
import { versionOf, type VersionProbe } from "./process";

export interface CodegraphSearch {
  managedPath: string;
  onPath: string | null;
  probe: VersionProbe;
}

export class CodegraphVersions {
  private versions = new Map<string, { identity: string; version: string }>();

  clear() {
    this.versions.clear();
  }

  private async confirmedVersion(executable: string, probe: VersionProbe) {
    const identity = await executableFingerprint(executable);
    if (!identity) {
      this.versions.delete(executable);
      return;
    }
    const cached = this.versions.get(executable);
    if (cached?.identity === identity && cached.version) return cached.version;
    const version = await versionOf(executable, probe).catch(() => undefined);
    if (!version) return;
    if (identity !== (await executableFingerprint(executable))) return;
    this.versions.set(executable, { identity, version });
    return version;
  }

  async find({ managedPath, onPath, probe }: CodegraphSearch) {
    const candidates: [string, "managed" | "path"][] = [[managedPath, "managed"]];
    if (onPath) candidates.push([resolve(onPath), "path"]);
    for (const [path, source] of candidates) {
      probe.signal?.throwIfAborted();
      const executable = await realpath(path).catch(() => undefined);
      if (!executable) continue;
      const version = await this.confirmedVersion(executable, probe);
      if (version) return { executable, source, version };
    }
  }
}
