import type { Attachment } from "./types";

export type MentionRange = {
  name: string;
  start: number;
  end: number;
};

export interface SentPrompt {
  text: string;
  mentionRanges?: MentionRange[];
}

export function mentionsName(written: string, name: string) {
  if (!name) return false;
  const token = "@" + name;
  let position = written.indexOf(token);
  while (position >= 0) {
    const before = written.charAt(position - 1);
    const after = written.charAt(position + token.length);
    if (!/[\w@]/.test(before) && !/[\w-]/.test(after)) return true;
    position = written.indexOf(token, position + 1);
  }
  return false;
}

export function indexMentions(text: string, draft?: string, attachments?: Attachment[]): SentPrompt {
  const written = draft?.trim();
  if (!written || !attachments?.length || !text.startsWith(written)) return { text };
  const mentionRanges: MentionRange[] = [];
  let start = written.length;
  for (const attachment of attachments) {
    if (attachment.kind !== "text" || !attachment.text) continue;
    const section = "\n\n" + attachment.text;
    if (!text.startsWith(section, start)) return { text };
    const end = start + section.length;
    if (mentionsName(written, attachment.name))
      mentionRanges.push({ name: attachment.name, start, end });
    start = end;
  }
  return mentionRanges.length ? { text, mentionRanges } : { text };
}

export function withoutMentions({ text, mentionRanges }: SentPrompt) {
  if (!mentionRanges?.length) return text;
  let visible = "";
  let offset = 0;
  for (const { start, end } of mentionRanges) {
    if (start < offset || end <= start || end > text.length || !text.startsWith("\n\n", start)) return text;
    visible += text.slice(offset, start);
    offset = end;
  }
  return visible + text.slice(offset);
}
