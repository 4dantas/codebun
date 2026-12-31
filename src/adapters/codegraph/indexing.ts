import { resolve } from "node:path";
import type { CodegraphProjectStatus, CodegraphStatus, Failure } from "../../domain/managed-tools";
import { CodegraphError, toFailure } from "./errors";
import { foreignIndexMessage, initializationDetail, projectIndex, rootDirectory } from "./project-index";
import { runCodegraph } from "./process";

const suppressGitHookOfferDuringInit = {
  CODEGRAPH_NO_WATCH: "0",
  CODEGRAPH_FORCE_WATCH: "1",
};

export interface IndexingHost {
  home: () => string;
  timeoutMs: () => number | undefined;
  processEnvironment: () => Record<string, string>;
  findExecutable: (signal: AbortSignal) => Promise<string | undefined>;
  status: (root: string) => Promise<CodegraphStatus>;
}

interface Indexing {
  abort: AbortController;
  promise: Promise<CodegraphStatus>;
  active: boolean;
}

export class CodegraphIndexing {
  private indexing = new Map<string, Indexing>();
  private failures = new Map<string, Failure>();

  constructor(private readonly host: IndexingHost) {}

  isRunning(root: string) {
    return this.indexing.has(resolve(root));
  }

  cancel(root: string) {
    this.indexing.get(resolve(root))?.abort.abort();
  }

  cancelAll() {
    for (const indexing of this.indexing.values()) indexing.abort.abort();
  }

  pending() {
    return Array.from(this.indexing.values(), (indexing) => indexing.promise);
  }

  async projectStatus(root: string): Promise<CodegraphProjectStatus> {
    const key = resolve(root);
    try {
      const path = await rootDirectory(root, this.host.home());
      const index = await projectIndex(path);
      const error: Failure | undefined = index.foreign
        ? { code: "root", detail: foreignIndexMessage }
        : this.failures.get(key);
      const isRebuildNeeded = index.exists && !index.complete && !index.foreign;
      return {
        root: key,
        state: this.projectState(key, index.complete, error),
        ...(isRebuildNeeded ? { rebuild: true } : {}),
        ...(error ? { error } : {}),
      };
    } catch (error) {
      return { root: key, state: "error", error: toFailure(error, "root") };
    }
  }

  private projectState(key: string, isComplete: boolean, error?: Failure) {
    if (this.indexing.get(key)?.active) return "indexing";
    if (isComplete) return "ready";
    return error ? "error" : "absent";
  }

  initialize(root: string): Promise<CodegraphStatus> {
    const key = resolve(root);
    const pending = this.indexing.get(key);
    if (pending) return pending.promise;
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(this.host.timeoutMs() ?? 600_000);
    const signal = AbortSignal.any([abort.signal, deadline]);
    const operation = this.initializeProject(root, signal);
    const promise = operation
      .then(
        () => {
          this.failures.delete(key);
        },
        (error) => {
          this.failures.set(key, indexingFailure(error, { abort: abort.signal, deadline }));
        },
      )
      .finally(() => {
        const indexing = this.indexing.get(key);
        if (indexing) indexing.active = false;
      })
      .then(() => this.host.status(root))
      .finally(() => {
        this.indexing.delete(key);
      });
    this.indexing.set(key, { abort, promise, active: true });
    return promise;
  }

  private async initializeProject(root: string, signal: AbortSignal) {
    const path = await rootDirectory(root, this.host.home());
    const executable = await this.host.findExecutable(signal);
    signal.throwIfAborted();
    if (!executable) throw new CodegraphError("not-installed");
    const index = await projectIndex(path);
    if (index.foreign) throw new CodegraphError("root", foreignIndexMessage);
    const result = await runCodegraph([executable, ...indexCommand(path, index)], {
      cwd: path,
      signal,
      env: { ...this.host.processEnvironment(), ...suppressGitHookOfferDuringInit },
    });
    if (result.code !== 0 || !(await projectIndex(path)).complete)
      throw new CodegraphError("index", initializationDetail(result));
  }
}

function indexCommand(path: string, index: { complete: boolean; schemaAbsent: boolean }) {
  if (index.complete) return ["sync", path, "--quiet"];
  return index.schemaAbsent ? ["init", path, "--yes"] : ["index", path, "--quiet"];
}

function indexingFailure(
  error: unknown,
  { abort, deadline }: { abort: AbortSignal; deadline: AbortSignal },
): Failure {
  if (abort.aborted) return { code: "cancelled" };
  if (deadline.aborted) return { code: "index", detail: "Indexing timed out" };
  return toFailure(error, "index");
}
