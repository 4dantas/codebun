import {
  textLimits,
  type TextMatch,
  RejectedPatternError,
  type MatchLocator,
  toTextMatch,
} from "./search-match";

interface ToolSearch {
  locateMatch: MatchLocator;
  signal: AbortSignal;
  regex?: boolean;
}

interface ToolRun {
  child: Bun.Subprocess;
  matches: TextMatch[];
  wasStopped: boolean;
  stop(): void;
}

export type SpawnSearchTool = (argv: string[], cwd: string, capturesErrors: boolean) => Bun.Subprocess;

function trackTool(child: Bun.Subprocess): ToolRun {
  const run: ToolRun = {
    child,
    matches: [],
    wasStopped: false,
    stop() {
      run.wasStopped = true;
      child.kill();
    },
  };
  return run;
}

function collectLine(run: ToolRun, line: string, locateMatch: MatchLocator) {
  const matchFields = /^(?:\.\/)?([^\0]+)\0(\d+)[:\0](.*)$/.exec(line);
  if (matchFields)
    run.matches.push(
      toTextMatch(
        { path: matchFields[1]!, line: Number(matchFields[2]), text: matchFields[3]! },
        locateMatch,
      ),
    );
}

async function collectMatches(run: ToolRun, locateMatch: MatchLocator) {
  const decoder = new TextDecoder();
  let partialLine = "";
  const reader = (run.child.stdout as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    const lines = (
      partialLine + decoder.decode(chunk, { stream: true })
    ).split("\n");
    partialLine = lines.pop()!;
    for (const line of lines) {
      collectLine(run, line, locateMatch);
      if (run.matches.length >= textLimits.maxResults) break;
    }
    if (
      run.matches.length >= textLimits.maxResults ||
      partialLine.length > textLimits.maxFileBytes
    )
      run.stop();
    if (run.wasStopped) break;
  }
}

async function readUntilDeadline(run: ToolRun, { locateMatch, signal }: ToolSearch) {
  const timer = setTimeout(run.stop, textLimits.timeoutMs);
  signal.addEventListener("abort", run.stop);
  try {
    await collectMatches(run, locateMatch);
  } catch {
    run.stop();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", run.stop);
  }
}

async function requireAcceptedPattern(run: ToolRun, errorOutput: Promise<string>) {
  if (run.matches.length || run.wasStopped || (await run.child.exited) !== 2) return;
  const message = (await errorOutput).trim();
  if (/regex|not allowed|PCRE|size limit/i.test(message))
    throw new RejectedPatternError(message.slice(0, 600));
}

export async function runSearchTool(
  spawn: SpawnSearchTool,
  { argv, cwd }: { argv: string[]; cwd: string },
  search: ToolSearch,
) {
  if (!Bun.which(argv[0]!)) return undefined;
  const run = trackTool(spawn(argv, cwd, !!search.regex));
  const errorOutput = search.regex
    ? new Response(run.child.stderr as ReadableStream).text().catch(() => "")
    : undefined;
  await readUntilDeadline(run, search);
  if (search.signal.aborted) throw new Error("Search cancelled");
  if (errorOutput) await requireAcceptedPattern(run, errorOutput);
  return run.matches.length || (!run.wasStopped && (await run.child.exited) <= 1)
    ? run.matches
    : undefined;
}
