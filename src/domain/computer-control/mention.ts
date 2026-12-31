import type { Attachment } from "../types";

const screenMentions = {
  copiloto: /(?:^|\s)@ ?copiloto(?=$|[\s,:!?]|\.(?:\s|$))/iu,
  autopiloto: /(?:^|\s)@ ?autopiloto(?=$|[\s,:!?]|\.(?:\s|$))/iu,
};

export function mentionsScreenFeature(name: keyof typeof screenMentions, draft: string, attachments?: Attachment[]) {
  if (draft.trimStart().startsWith("/") || !draft.includes("@")) return false;
  if (attachments?.some((attachment) => attachment.name.toLowerCase() === name)) return false;
  const prose = draft
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ");
  return screenMentions[name].test(prose);
}

export function mentionsCopiloto(draft: string, attachments?: Attachment[]) {
  return mentionsScreenFeature("copiloto", draft, attachments);
}
