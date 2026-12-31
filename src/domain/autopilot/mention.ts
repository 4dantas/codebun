import type { Attachment } from "../types";
import { mentionsScreenFeature } from "../computer-control/mention";

export function mentionsAutopiloto(draft: string, attachments?: Attachment[]) {
  return mentionsScreenFeature("autopiloto", draft, attachments);
}
