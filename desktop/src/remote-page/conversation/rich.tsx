import type { ReactElement, ReactNode } from "react";
import { parseTextBlocks, type TextBlock } from "./text-blocks";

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

const MAX_HEADING_LEVEL = 6;
const FIRST_HEADING_LEVEL = 3;

function renderTextBlock(block: TextBlock, key: string): ReactElement {
  if (block.kind === "heading") {
    const Heading = `h${Math.min(MAX_HEADING_LEVEL, block.level + FIRST_HEADING_LEVEL - 1)}` as "h3";
    return <Heading key={key}>{renderInlineMarkup(block.text)}</Heading>;
  }
  if (block.kind === "list") {
    const items = block.items.map((item, itemIndex) => (
      <li key={itemIndex}>{renderInlineMarkup(item)}</li>
    ));
    return block.ordered ? (
      <ol key={key} start={block.start === 1 ? undefined : block.start}>
        {items}
      </ol>
    ) : (
      <ul key={key}>{items}</ul>
    );
  }
  if (block.kind === "quote")
    return <blockquote key={key}>{renderInlineMarkup(block.text)}</blockquote>;
  if (block.kind === "table")
    return (
      <div key={key} className="remote-table-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {block.header.map((cell, cellIndex) => (
                <th key={cellIndex}>{renderInlineMarkup(cell)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex}>{renderInlineMarkup(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return <p key={key}>{renderInlineMarkup(block.text)}</p>;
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
      {splitReplySegments(text).flatMap((segment, index) =>
        "code" in segment
          ? [
              <pre key={`code-${index}`} tabIndex={0}>
                <code>{segment.code}</code>
              </pre>,
            ]
          : parseTextBlocks(segment.text).map((block, blockIndex) =>
              renderTextBlock(block, `text-${index}-${blockIndex}`),
            ),
      )}
    </div>
  );
}
