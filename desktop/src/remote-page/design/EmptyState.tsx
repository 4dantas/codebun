import type { ReactNode } from "react";
import { cx } from "./cx";

export function EmptyState({
  illustration,
  title,
  text,
  actions,
  compact,
  className,
}: {
  illustration?: ReactNode;
  title: ReactNode;
  text?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cx(
        "flex h-full min-h-0 w-full flex-col items-center justify-center overflow-hidden text-center",
        compact ? "gap-3 p-4" : "gap-4 p-8",
        className,
      )}
    >
      {illustration && (
        <div className={cx("shrink-0", compact ? "w-36" : "w-56")}>{illustration}</div>
      )}
      <div className="max-w-80">
        <h2 className={cx("font-medium text-fg", compact ? "text-base" : "text-md")}>{title}</h2>
        {text && <p className="mt-1 text-pretty text-muted">{text}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div>}
    </div>
  );
}
