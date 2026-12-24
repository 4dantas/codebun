import { skillsDir } from "../src/adapters/mcp/registry-files";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deferred } from "../src/adapters/engines/rpc";
import type {
  EngineAdapter,
  EngineId,
  EventSink,
  NativeSession,
  SessionOptions,
  TurnResult,
} from "../src/domain/types";
export async function run(args: string[], cwd?: string) {
  const p = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@codebun",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@codebun",
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code) throw new Error(err);
  return out.trim();
}
export async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "codebun-test-"));
  const repo = join(directory, "repo");
  await mkdir(repo);
  await run(["git", "init", "-q", repo]);
  await writeFile(join(repo, "main.txt"), "first\nsecond\nthird\n");
  await writeFile(join(repo, ".gitignore"), "ignored.txt\n");
  await run(["git", "add", "."], repo);
  await run(["git", "commit", "-qm", "initial"], repo);
  return {
    directory,
    repo,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
export class FakeAdapter implements EngineAdapter {
  sessions: {
    options: SessionOptions;
    sink: EventSink;
    session: NativeSession;
    prompts: string[];
    steered: string[];
    wait?: ReturnType<typeof deferred<TurnResult>>;
  }[] = [];
  hold = false;
  steerable = true;
  steerReply?: string;
  steerAnswer?: () => Promise<void>;
  failOpen = false;
  maxActive = 0;
  active = 0;
  constructor(readonly id: EngineId) {}
  async probe() {
    return {
      engine: this.id,
      available: true,
      version: "fixture",
      auth: "fixture",
    };
  }
  async open(options: SessionOptions, sink: EventSink): Promise<NativeSession> {
    if (this.failOpen) throw new Error("Cannot connect");
    const self = this;
    const record = {
      options,
      sink,
      prompts: [] as string[],
      steered: [] as string[],
      session: null as unknown as NativeSession,
      wait: undefined as ReturnType<typeof deferred<TurnResult>> | undefined,
    };
    const session: NativeSession = {
      id: options.resume || `${this.id}-${this.sessions.length}`,
      engine: this.id,
      capabilities: {
        resume: true,
        multiRoot: true,
        mcp: true,
        plan: true,
        nativeSubagents: false,
        models: ["fixture"],
      },
      async turn(prompt) {
        record.prompts.push(prompt);
        self.active++;
        self.maxActive = Math.max(self.maxActive, self.active);
        try {
          if (self.hold) {
            record.wait = deferred<TurnResult>();
            return await record.wait.promise;
          }
          sink.emit({ type: "text", text: `Reply ${self.id}` });
          return { text: `Reply ${self.id}`, status: "completed" };
        } finally {
          self.active--;
          record.wait = undefined;
        }
      },
      async interrupt() {
        record.wait?.resolve({ text: "", status: "cancelled" });
      },
      async steer(text) {
        if (!self.steerable || !record.wait) throw new Error("No turn to steer");
        record.steered.push(text);
        if (self.steerReply) setTimeout(() => sink.emit({ type: "text", text: self.steerReply! }), 0);
        await self.steerAnswer?.();
      },
      async close() {
        record.wait?.resolve({ text: "", status: "cancelled" });
      },
    };
    record.session = session;
    this.sessions.push(record);
    return session;
  }
}
export const fakeAdapters = () => ({
  codex: new FakeAdapter("codex"),
  claude: new FakeAdapter("claude"),
  antigravity: new FakeAdapter("antigravity"),
  cursor: new FakeAdapter("cursor"),
  opencode: new FakeAdapter("opencode"),
  "acp:qwen-code": new FakeAdapter("acp:qwen-code"),
  "acp:kimi-code": new FakeAdapter("acp:kimi-code"),
});
export async function until(check: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("Condition timed out");
    await Bun.sleep(10);
  }
}

export async function writeSkill(name: string, content: string) {
  const directory = join(skillsDir(), name);
  await mkdir(directory, { recursive: true });
  const path = join(directory, "SKILL.md");
  await writeFile(path, content);
  return path;
}
