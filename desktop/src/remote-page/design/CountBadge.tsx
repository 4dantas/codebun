import { Badge } from "@heroui/react";
import type { ReactNode } from "react";

export function CountBadge({
  count,
  tone = "accent",
  children,
}: {
  count?: number | string;
  tone?: "accent" | "warning";
  children: ReactNode;
}) {
  const shown = typeof count === "number" ? (count > 99 ? "99+" : count > 0 ? String(count) : "") : count;
  return (
    <Badge.Anchor>
      {children}
      {shown && (
        <Badge aria-hidden size="sm" variant="primary" color={tone} placement="top-right" className="count-badge">
          {shown}
        </Badge>
      )}
    </Badge.Anchor>
  );
}
