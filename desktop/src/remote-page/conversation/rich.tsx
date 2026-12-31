import { memo, useMemo, type ReactElement } from "react";
import { cx } from "../design/cx";
import { useT } from "../i18n";
import { readInlineText, renderInlineMarkup } from "./inline-markup";
import { RichCode } from "./rich-code";
import { RichTable } from "./rich-table";
import { parseTextBlocks, type TextBlock } from "./text-blocks";
import styles from "./rich.module.css";

const MAX_HEADING_LEVEL = 6;
const FIRST_HEADING_LEVEL = 3;

type RenderOptions = {
  interactive: boolean;
  taskLabel: string;
  newTabLabel?: string;
};

function renderList(
  block: Extract<TextBlock, { kind: "list" }>,
  key: number,
  options: RenderOptions,
) {
  const List = block.ordered ? "ol" : "ul";
  return (
    <List
      key={key}
      start={block.ordered && block.start !== 1 ? block.start : undefined}
      className={styles.list}
    >
      {block.items.map(({ checked, blocks }, itemIndex) => {
        if (checked === undefined)
          return (
            <li key={itemIndex}>{renderContainerContent(blocks, options)}</li>
          );
        const first = blocks[0];
        const label =
          first?.kind === "paragraph" ? readInlineText(first.text) : "";
        return (
          <li key={itemIndex} className={styles.task}>
            <div className={styles.taskRow}>
              <input
                type="checkbox"
                checked={checked}
                disabled
                aria-label={label || options.taskLabel}
              />
              <div className={styles.flow}>
                {renderContainerContent(blocks, options)}
              </div>
            </div>
          </li>
        );
      })}
    </List>
  );
}

function renderTextBlock(
  block: TextBlock,
  key: number,
  options: RenderOptions,
): ReactElement {
  if (block.kind === "heading") {
    const Heading =
      `h${Math.min(MAX_HEADING_LEVEL, block.level + FIRST_HEADING_LEVEL - 1)}` as "h3";
    return (
      <Heading key={key}>
        {renderInlineMarkup(block.text, options.newTabLabel)}
      </Heading>
    );
  }
  if (block.kind === "list") return renderList(block, key, options);
  if (block.kind === "quote")
    return (
      <blockquote key={key} className={styles.flow}>
        {renderContainerContent(block.blocks, options)}
      </blockquote>
    );
  return renderLeafBlock(block, key, options);
}

function renderLeafBlock(
  block: Extract<TextBlock, { kind: "code" | "table" | "paragraph" }>,
  key: number,
  options: RenderOptions,
): ReactElement {
  if (block.kind === "code")
    return (
      <RichCode key={key} block={block} interactive={options.interactive} />
    );
  if (block.kind === "table")
    return (
      <RichTable key={key} block={block} interactive={options.interactive} />
    );
  return <p key={key}>{renderInlineMarkup(block.text, options.newTabLabel)}</p>;
}

function renderBlocks(blocks: TextBlock[], options: RenderOptions) {
  return blocks.map((block, index) => renderTextBlock(block, index, options));
}

function renderContainerContent(blocks: TextBlock[], options: RenderOptions) {
  const first = blocks[0];
  if (blocks.length === 1 && first?.kind === "paragraph")
    return renderInlineMarkup(first.text, options.newTabLabel);
  return renderBlocks(blocks, options);
}

export const Rich = memo(function Rich({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const t = useT();
  const blocks = useMemo(() => parseTextBlocks(text), [text]);
  const interactive = !className?.split(/\s+/).includes("remote-clamp");
  const options = {
    interactive,
    taskLabel: t("rich.task"),
    newTabLabel: interactive ? t("rich.newTab") : undefined,
  };

  return (
    <div className={cx("remote-rich", styles.root, className)}>
      {renderBlocks(blocks, options)}
    </div>
  );
});
