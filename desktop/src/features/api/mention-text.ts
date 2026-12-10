export const mentionTextLimit = 60_000;

export function clipMentionText(text: string, limit: number, keep: "tail" | "head") {
  if (text.length <= limit) return text;
  const note = `[truncated: ${keep === "tail" ? "only the last" : "only the first"} ${limit} of ${text.length} characters]`;
  return keep === "tail" ? `${note}\n${text.slice(-limit)}` : `${text.slice(0, limit)}\n${note}`;
}
