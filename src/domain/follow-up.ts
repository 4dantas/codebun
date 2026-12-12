const CODE_FENCE = /^\s*(```|~~~)/;
const QUOTE_LINE = /^\s*>/;
const CLOSING_PUNCTUATION = /["'”’)\]*_`]+$/;

function lastProseLine(agentMessage: string): string | undefined {
  let insideFence = false;
  let lastLine: string | undefined;
  for (const line of agentMessage.split("\n")) {
    if (CODE_FENCE.test(line)) {
      insideFence = !insideFence;
      lastLine = undefined;
    } else if (insideFence || QUOTE_LINE.test(line)) lastLine = undefined;
    else if (line.trim()) lastLine = line.trim();
  }
  return lastLine;
}

export function endsWithQuestion(agentMessage: string): boolean {
  const line = lastProseLine(agentMessage);
  return !!line && line.replace(CLOSING_PUNCTUATION, "").endsWith("?");
}
