import type { VerificationCheck } from "../types";

export interface ToolRecord {
  id: string;
  kind?: string;
  state?: string;
  target?: string;
  detail?: string;
}

const refusals = [
  /^\s*i (can(?:no|')t|cannot|am unable to|won't) (help|assist)\b/i,
  /^\s*i'm (sorry|unable)\b.{0,40}\b(can't|cannot|unable)\b/i,
  /^\s*(desculpe|sinto muito)?,?\s*(eu )?(não posso|não consigo) (te )?(ajudar|ajudá-lo|ajudar com isso)/i,
];

export function checkOutput(
  text?: string,
): { ok: true } | { ok: false; reason: string } {
  if (!text || !text.trim()) return { ok: false, reason: "empty answer" };
  if (text.length < 400 && refusals.some((rule) => rule.test(text)))
    return { ok: false, reason: "refusal" };
  if (repeatedLine(text))
    return { ok: false, reason: "degenerate answer (repeated line)" };
  if ((text.match(/^\s*```/gm)?.length ?? 0) % 2)
    return { ok: false, reason: "unbalanced code fence" };
  return { ok: true };
}

function repeatedLine(text: string): boolean {
  let previousLine = "";
  let repeatedCount = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length < 4) continue;
    repeatedCount = line === previousLine ? repeatedCount + 1 : 1;
    previousLine = line;
    if (repeatedCount >= 5) return true;
  }
  return false;
}

const verifierCommand =
  /(?:bun test|(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|typecheck|check|build)|npx tsc|bunx tsc|tsc|eslint|biome|vitest|jest|pytest|cargo (?:test|check|build|clippy)|go (?:test|vet|build)|make (?:test|check|lint))\b/g;
const commandStart =
  /(?:^|[;&|]|-l?c\s+['"]|\b(?:timeout(?:\s+-\S+)*\s+\S+|time|rtk|exec|env|flock(?:\s+-\S+)*(?:\s+\d+)?\s+\S+|-p\s+\S+|-q|--scope|--user))\s*(?:[A-Za-z_]\w*=\S*\s+)*$/;
const canHideExitCode = (rest: string) =>
  /[;|\n]|…|(?<![&><\\])&(?![&>])/.test(rest);
export const isVerifier = (command = "") =>
  [...command.matchAll(verifierCommand)].some(
    (match) =>
      commandStart.test(command.slice(0, match.index)) &&
      !canHideExitCode(command.slice(match.index! + match[0].length)),
  );
const isFinishedState = (state?: string) =>
  state === "completed" || state === "failed";

export function checkKind(command: string): VerificationCheck["kind"] {
  const matched =
    [...command.matchAll(verifierCommand)].find((match) =>
      commandStart.test(command.slice(0, match.index)),
    )?.[0] ?? "";
  if (/test|jest/.test(matched)) return "test";
  if (/tsc|typecheck|check$/.test(matched)) return "typecheck";
  if (/lint|clippy|biome|vet/.test(matched)) return "lint";
  if (/build/.test(matched)) return "build";
  return "custom";
}

export function verificationChecks(tools: ToolRecord[]): VerificationCheck[] {
  const firstToolIndex = new Map<string, number>();
  const latestToolRecords = new Map<string, ToolRecord>();
  let lastEditIndex = -1;
  tools.forEach((tool, index) => {
    if (!firstToolIndex.has(tool.id)) firstToolIndex.set(tool.id, index);
    const merged = { ...latestToolRecords.get(tool.id), ...tool };
    latestToolRecords.set(tool.id, merged);
    if (merged.kind === "edit" || merged.kind === "write")
      lastEditIndex = index;
  });
  const runs = [...latestToolRecords.values()]
    .filter(
      (tool) =>
        tool.kind === "run" &&
        isFinishedState(tool.state) &&
        firstToolIndex.get(tool.id)! > lastEditIndex &&
        isVerifier(tool.target),
    )
    .sort((a, b) => firstToolIndex.get(a.id)! - firstToolIndex.get(b.id)!);
  const checks = new Map<string, VerificationCheck>();
  for (const tool of runs) {
    const command = tool.target!.trim();
    checks.delete(command);
    checks.set(command, {
      command,
      kind: checkKind(command),
      passed: tool.state === "completed",
      origin: "agent",
    });
  }
  return [...checks.values()];
}

export function decidingCheck(checks: VerificationCheck[]) {
  const selected =
    checks.findLast((check) => check.passed !== true) ?? checks.at(-1);
  if (selected)
    return { command: selected.command, passed: selected.passed === true };
}

export function verification(tools: ToolRecord[]) {
  return decidingCheck(verificationChecks(tools));
}

const testFile = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\./;
const configFile =
  /(^|\/)(tsconfig[^/]*\.json|\.?eslint(rc|\.config)[^/]*|biome\.jsonc?|\.?prettier(rc|\.config)[^/]*|(vitest|jest)\.config\.[^/]+|bunfig\.toml)$|(^|\/)\.github\/workflows\//;
const scriptLine = /"(test|lint|typecheck|check|build)"/;
const skipping = /\.skip\(|\.only\(|test\.todo|\bxit\(|\bxdescribe\(/;

function patchedFile(line: string, file: string): string {
  if (line.startsWith("diff --git ")) return line.split(" b/")[1] ?? "";
  const isHeader = line.startsWith("+++ ") || line.startsWith("--- ");
  const name = isHeader ? line.slice(4).replace(/^[ab]\//, "") : "/dev/null";
  return name === "/dev/null" ? file : name;
}

const isChangedLine = (line: string) =>
  (line[0] === "+" || line[0] === "-") && !line.startsWith("+++") && !line.startsWith("---");

const changesScript = (file: string, line: string) =>
  /(^|\/)package\.json$/.test(file) && scriptLine.test(line);

function weakeningFlags(file: string, line: string): string[] {
  const flags: string[] = [];
  if (changesScript(file, line)) flags.push("edited-verifier-config");
  if (!testFile.test(file)) return flags;
  if (line[0] === "-" && line.slice(1).trim()) flags.push("edited-tests");
  if (line[0] === "+" && skipping.test(line)) flags.push("skipped-tests");
  return flags;
}

export function weakenedChecks(patch?: string): string[] {
  if (!patch) return [];
  const found = new Set<string>();
  let file = "";
  for (const line of patch.split("\n")) {
    file = patchedFile(line, file);
    if (line.startsWith("+++ ")) continue;
    if (configFile.test(file)) found.add("edited-verifier-config");
    if (isChangedLine(line))
      for (const flag of weakeningFlags(file, line)) found.add(flag);
  }
  return [...found];
}
