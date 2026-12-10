import type { CSSProperties } from "react";
import { useAgentDisplay } from "./agents";
import { cx } from "./cx";
import { Bot } from "./icons";

export function EngineMark({
  engine,
  size = 16,
  title,
  className,
}: {
  engine: string;
  size?: number;
  title?: string;
  className?: string;
}) {
  const { display, iconUrl } = useAgentDisplay(engine);
  if (!display || !iconUrl)
    return <Bot aria-label={title} style={{ width: size, height: size }} className={cx("shrink-0 text-muted", className)} />;
  if (display.preservesIconColors)
    return (
      <img
        src={iconUrl}
        width={size}
        height={size}
        alt={title ?? ""}
        draggable={false}
        className={cx("shrink-0", className)}
      />
    );
  const accessibility = title ? { role: "img", "aria-label": title } : { "aria-hidden": true };
  return (
    <svg
      {...accessibility}
      width={size}
      height={size}
      className={cx("engine-mark shrink-0", className)}
      style={
        {
          "--engine-mark-drawing": `url("${iconUrl}")`,
          "--engine-mark-light": display.lightColor,
          "--engine-mark-dark": display.darkColor,
        } as CSSProperties
      }
    >
      <rect width="100%" height="100%" fill="currentColor" />
    </svg>
  );
}
