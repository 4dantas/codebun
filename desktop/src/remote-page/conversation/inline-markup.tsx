import type { ReactNode } from "react";
import { Formula } from "./rich-visuals";
import styles from "./rich.module.css";

import { parseInlineMarkup } from "./inline-tokens";
export { readInlineText } from "./inline-tokens";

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
