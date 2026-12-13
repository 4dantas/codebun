import type { ReactNode } from "react";
import { Formula } from "./rich-visuals";
import styles from "./rich.module.css";

type InlinePart =
  | { kind: "text" | "code" | "strong" | "formula"; text: string }
  | { kind: "link"; text: string; href: string };

const MARKDOWN_LINK =
  /^!?\[([^\[\]\n]*)\]\(<?((?:[^\s()<>]|\([^\s()<>]*\))*)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)$/;
const INLINE_MARKUP =
  /(`[^`\n]+`|\$\$[^$]{1,2048}\$\$|(?<![\\$])\$(?![\s$])[^$\n]{1,2048}(?<!\s)\$(?![\d$])|\*\*[^*\n]+\*\*|!?\[[^\[\]\n]*\]\(<?(?:[^\s()<>]|\([^\s()<>]*\))*>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)|<\/?[a-z][^<>\n]*>|(?<![\w/])https?:\/\/[^\s<>"'`]+|\\[\\`*[\]<>])/gi;
const UNSAFE_URL_CHARACTER = /[\s\p{Cc}\p{Cf}\\]/u;
const TRAILING_URL_PUNCTUATION = /[.,!?;:*}]/;

function readSafeHref(destination: string) {
  if (
    !/^https?:\/\/[^/]/i.test(destination) ||
    UNSAFE_URL_CHARACTER.test(destination)
  )
    return undefined;
  try {
    const url = new URL(destination);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function parseLink(
  text: string,
  destination: string,
  fallback: string,
): InlinePart {
  const href = readSafeHref(destination);
  return href ? { kind: "link", text, href } : { kind: "text", text: fallback };
}

function splitBareLink(token: string): InlinePart[] {
  let end = token.length;
  let openParens = 0;
  let openBrackets = 0;
  for (const character of token) {
    if (character === "(") openParens += 1;
    if (character === ")") openParens -= 1;
    if (character === "[") openBrackets += 1;
    if (character === "]") openBrackets -= 1;
  }
  while (end > 0) {
    const last = token[end - 1]!;
    if (last === ")" && openParens < 0) openParens += 1;
    else if (last === "]" && openBrackets < 0) openBrackets += 1;
    else if (!TRAILING_URL_PUNCTUATION.test(last)) break;
    end -= 1;
  }
  const destination = token.slice(0, end);
  return [
    parseLink(destination, destination, destination),
    { kind: "text", text: token.slice(end) },
  ];
}

function parseInlineToken(token: string): InlinePart[] {
  if (token.startsWith("`"))
    return [{ kind: "code", text: token.slice(1, -1) }];
  if (token.startsWith("$") && !/^\$\d[\d.,]*\s/.test(token))
    return [{ kind: "formula", text: token }];
  if (token.startsWith("**"))
    return [{ kind: "strong", text: token.slice(2, -2) }];
  if (token.startsWith("\\")) return [{ kind: "text", text: token.slice(1) }];
  if (token.startsWith("[")) {
    const link = MARKDOWN_LINK.exec(token)!;
    return [parseLink(link[1] || link[2]!, link[2]!, token)];
  }
  if (/^<https?:\/\//i.test(token))
    return [parseLink(token.slice(1, -1), token.slice(1, -1), token)];
  if (/^https?:\/\//i.test(token)) return splitBareLink(token);
  return [{ kind: "text", text: token }];
}

function parseInlineMarkup(text: string): InlinePart[] {
  return text
    .split(INLINE_MARKUP)
    .flatMap((token, index) =>
      index % 2 ? parseInlineToken(token) : [{ kind: "text", text: token }],
    );
}

export function readInlineText(text: string): string {
  return parseInlineMarkup(text)
    .map((part) => part.kind === "strong" ? readInlineText(part.text) : part.text)
    .join("");
}

export function renderInlineMarkup(
  text: string,
  newTabLabel?: string,
): ReactNode[] {
  return parseInlineMarkup(text).map((part, index) => {
    if (part.kind === "formula") {
      const display = part.text.startsWith("$$");
      const delimiter = display ? 2 : 1;
      return <Formula key={index} source={part.text.slice(delimiter, -delimiter).trim()} display={display} />;
    }
    if (part.kind === "code") return <code key={index}>{part.text}</code>;
    if (part.kind === "strong") return <strong key={index}>{renderInlineMarkup(part.text, newTabLabel)}</strong>;
    if (part.kind === "link" && newTabLabel)
      return (
        <a
          key={index}
          className={styles.link}
          href={part.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {part.text}
          <span className="sr-only"> ({newTabLabel})</span>
        </a>
      );
    return part.text;
  });
}
