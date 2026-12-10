import type { ReactNode } from "react";

export type Segment = { text: string } | { code: string; language: string };

export function splitReplySegments(source: string): Segment[] {
  const segments: Segment[] = [];
  let code: { language: string; lines: string[] } | undefined;
  let text: string[] = [];
  const flushText = () => {
    const joined = text.join("\n").trim();
    if (joined) segments.push({ text: joined });
    text = [];
  };
  for (const line of source.split(/\r?\n/)) {
    const fence = /^\s*```([^`]*)$/.exec(line);
    if (!fence) (code ? code.lines : text).push(line);
    else if (code) {
      segments.push({ code: code.lines.join("\n"), language: code.language });
      code = undefined;
    } else {
      flushText();
      code = { language: fence[1]!.trim(), lines: [] };
    }
  }
  if (code)
    segments.push({ code: code.lines.join("\n"), language: code.language });
  flushText();
  return segments;
}

function renderInlineMarkup(text: string): ReactNode[] {
  return text
    .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
    .map((part, index) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`") ? (
        <code key={index}>{part.slice(1, -1)}</code>
      ) : part.length > 4 && part.startsWith("**") && part.endsWith("**") ? (
        <strong key={index}>{part.slice(2, -2)}</strong>
      ) : (
        part
      ),
    );
}

export function Rich({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return (
    <div className={`remote-rich ${className ?? ""}`}>
      {splitReplySegments(text).map((segment, index) =>
        "code" in segment ? (
          <pre key={index} tabIndex={0}>
            <code>{segment.code}</code>
          </pre>
        ) : (
          <p key={index}>{renderInlineMarkup(segment.text)}</p>
        ),
      )}
    </div>
  );
}
