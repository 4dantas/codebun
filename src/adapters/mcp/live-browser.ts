import { z } from "zod";
import { liveViewport, type BrowserAction } from "../../ports/live-browser";
import { t } from "../../i18n/core";

const maximumTypedLength = 4096;
const maximumScroll = 10000;
export const browserActionSchema = z
  .object({
    type: z.enum(["open", "view", "click", "scroll", "text", "key", "close"]),
    url: z
      .string()
      .url()
      .regex(/^https?:\/\//i)
      .optional(),
    x: z.number().int().min(0).lt(liveViewport.width).optional(),
    y: z.number().int().min(0).lt(liveViewport.height).optional(),
    deltaX: z.number().finite().min(-maximumScroll).max(maximumScroll).optional(),
    deltaY: z.number().finite().min(-maximumScroll).max(maximumScroll).optional(),
    text: z.string().min(1).max(maximumTypedLength).optional(),
    key: z
      .enum([
        "Enter",
        "Backspace",
        "Escape",
        "Tab",
        "Delete",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
        "PageUp",
        "PageDown",
      ])
      .optional(),
  })
  .strict();

export function parseBrowserAction(request: unknown): BrowserAction {
  const parsed = browserActionSchema.safeParse(request);
  if (!parsed.success) throw new Error(t("mcp.invalidToolInput"));
  const { type, url, x, y, key, text, deltaX, deltaY } = parsed.data;
  if (type === "open" && url) {
    const address = new URL(url);
    if (address.username || address.password) throw new Error(t("mcp.invalidToolInput"));
    return { type, url };
  }
  if (type === "view" || type === "close") return { type };
  if (type === "text" && text) return { type, text };
  if (type === "key" && key) return { type, key };
  if (type === "click" && x !== undefined && y !== undefined) return { type, x, y };
  if (type === "scroll" && (deltaX || deltaY))
    return {
      type,
      x: x ?? liveViewport.width / 2,
      y: y ?? liveViewport.height / 2,
      deltaX: deltaX ?? 0,
      deltaY: deltaY ?? 0,
    };
  throw new Error(t("mcp.invalidToolInput"));
}
