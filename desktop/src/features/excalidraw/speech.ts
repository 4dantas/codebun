const portugueseDrawingCommand = /^(?:por favor[,\s]+)?(?:desenh[ae]|pode desenhar)\s+no\s+(?:canvas|excalidraw|quadro)\b[\s,:–-]+(.+)$/isu;
const englishDrawingCommand = /^(?:please[,\s]+)?(?:can you )?(?:draw|sketch)\s+(?:on|in)\s+(?:the\s+)?(?:canvas|excalidraw|whiteboard)\b[\s,:–-]+(.+)$/isu;

export function readCallDrawingRequest(utterance: string) {
  const spoken = utterance.trim();
  return (portugueseDrawingCommand.exec(spoken) ?? englishDrawingCommand.exec(spoken))?.[1]?.trim();
}

export const drawingInstructions = [
  "Translate spoken descriptions into incremental Excalidraw shapes. Use only the supplied speech and scene summary. Never use tools or modify files.",
  "Return a JSON array only. Each new shape has kind (rectangle, ellipse, diamond, line, arrow or text), x, y, width, height, and optional label.",
  "Use scene coordinates. For lines and arrows width and height are signed offsets from the start. For shapes use positive dimensions. For text use label.",
  "Preserve the spoken language. Illustrate objects and relationships visually. Use multiple elements as needed. Place new objects near related existing ones without covering them.",
  "To rename an existing text element use {kind:'rename',id,label}. Only reference IDs from the supplied scene. Return [] if there is nothing to draw.",
].join(" ");

export function parseDrawingReply(
  reply: string,
  invalidDrawingMessage: () => string,
): unknown[] {
  const shapes: unknown = JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  if (!Array.isArray(shapes)) throw new Error(invalidDrawingMessage());
  return shapes;
}
