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

type BrowserRequest = z.infer<typeof browserActionSchema>;

function openAction({ url }: BrowserRequest): BrowserAction | undefined {
  if (!url) return;
  const address = new URL(url);
  if (address.username || address.password) throw new Error(t("mcp.invalidToolInput"));
  return { type: "open", url };
}

function clickAction({ x, y }: BrowserRequest): BrowserAction | undefined {
  if (x !== undefined && y !== undefined) return { type: "click", x, y };
}

function scrollAction({ x, y, deltaX, deltaY }: BrowserRequest): BrowserAction | undefined {
  if (!deltaX && !deltaY) return;
  return {
    type: "scroll",
    x: x ?? liveViewport.width / 2,
    y: y ?? liveViewport.height / 2,
    deltaX: deltaX ?? 0,
    deltaY: deltaY ?? 0,
  };
}

const browserActions: Record<BrowserRequest["type"], (request: BrowserRequest) => BrowserAction | undefined> = {
  open: openAction,
  view: () => ({ type: "view" }),
  close: () => ({ type: "close" }),
  text: ({ text }) => (text ? { type: "text", text } : undefined),
  key: ({ key }) => (key ? { type: "key", key } : undefined),
  click: clickAction,
  scroll: scrollAction,
};

export function parseBrowserAction(request: unknown): BrowserAction {
  const parsed = browserActionSchema.safeParse(request);
  if (!parsed.success) throw new Error(t("mcp.invalidToolInput"));
  const action = browserActions[parsed.data.type](parsed.data);
  if (!action) throw new Error(t("mcp.invalidToolInput"));
  return action;
}
