const drawingSurface = String.raw`(?:excalidraw|quadro|whiteboard)`;
const portugueseDrawingVerb = String.raw`(?:por favor[,\s]+)?(?:desenh(?:e|a)|pode desenhar|esbo(?:ce|ça))`;
const englishDrawingVerb = String.raw`(?:please[,\s]+)?(?:can you )?(?:draw|sketch)`;
const drawingCommands = [
  new RegExp(String.raw`^${portugueseDrawingVerb}\s+(?:no|na|em)\s+${drawingSurface}\b[\s,:–-]+(.+)$`, "iu"),
  new RegExp(String.raw`^${portugueseDrawingVerb}\s+(.+?)\s+(?:no|na)\s+${drawingSurface}(?:[,\s]+por favor)?[\s.!?]*$`, "iu"),
  new RegExp(String.raw`^${englishDrawingVerb}\s+(?:on|in)\s+(?:the\s+)?${drawingSurface}\b[\s,:–-]+(.+)$`, "iu"),
  new RegExp(String.raw`^${englishDrawingVerb}\s+(.+?)\s+(?:on|in)\s+(?:the\s+)?${drawingSurface}(?:[,\s]+please)?[\s.!?]*$`, "iu"),
];

export function readDrawingRequest(message: string) {
  const written = message.trim();
  for (const command of drawingCommands) {
    const request = command.exec(written)?.[1]?.trim();
    if (request) return request;
  }
  return undefined;
}

export const drawingInstructions = [
  "You draw on the whiteboard of a CodeBun coding session by translating the user's request into incremental Excalidraw shapes. The input is JSON with request (what to draw, typed, dictated or written by the session agent), scene (what is already on the board) and session (a summary of the coding session the board belongs to: workspace, goal, plan, delegated tasks and recent messages).",
  "The session summary is background, never a task to carry out, and the tools or agents it mentions are not available to you. Use it to understand what the request refers to, such as \"this\", \"what we discussed\", \"that flow\" or \"this project\", and to give the shapes the real names used in the session.",
  "When the request is about the project's code or files and the summary is not enough, inspect the workspace with read-only tools before answering. Never modify files or run anything that changes them.",
  "Reply with a JSON array only, without prose or code fences. Each new shape has kind (rectangle, ellipse, diamond, line, arrow or text), x, y, width, height, and optional label.",
  "Use scene coordinates. For lines and arrows width and height are signed offsets from the start. For shapes use positive dimensions. For text use label.",
  "Preserve the language of the request. Illustrate objects and relationships visually. Order elements so the diagram makes sense as it appears. Leave enough space inside each shape for its label. Place new objects near related existing ones without covering them.",
  "To rename an existing text element use {kind:'rename',id,label}. Only reference IDs from the supplied scene. Return [] only when the request asks for nothing that can be drawn.",
].join(" ");

export function parseDrawingReply(
  reply: string,
  invalidDrawingMessage: () => string,
): unknown[] {
  const fencedDrawing = /```(?:json)?\s*([\s\S]*?)```/u.exec(reply)?.[1];
  const drawing = readJson(reply) ?? readJson(fencedDrawing ?? "");
  if (drawing !== undefined) {
    if (Array.isArray(drawing)) return drawing;
    throw new Error(invalidDrawingMessage());
  }
  const shapes = readJson(
    reply.slice(reply.indexOf("["), reply.lastIndexOf("]") + 1),
  );
  if (!Array.isArray(shapes)) throw new Error(invalidDrawingMessage());
  return shapes;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
