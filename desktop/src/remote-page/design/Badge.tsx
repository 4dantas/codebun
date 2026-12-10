import { Chip } from "@heroui/react";
import type { ReactNode } from "react";
import { cx } from "./cx";

export type Tone =
  | "neutral"
  | "accent"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "reasoning";

const chip: Record<Tone, { color?: "default" | "accent" | "success" | "warning" | "danger"; className?: string }> = {
  neutral: { color: "default" },
  accent: { color: "accent" },
  success: { color: "success" },
  warning: { color: "warning" },
  error: { color: "danger" },
  info: { className: "chip--info" },
  reasoning: { className: "chip--reasoning" },
};
const dot: Record<Tone, string> = {
  neutral: "bg-subtle",
  accent: "bg-accent",
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  info: "bg-info",
  reasoning: "bg-reasoning",
};

export function Badge({
  tone = "neutral",
  className,
  children,
}: {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Chip variant="soft" size="sm" color={chip[tone].color} className={cx("font-mono", chip[tone].className, className)}>
      {children}
    </Chip>
  );
}

export function StatusDot({
  tone = "neutral",
  pulse,
  label,
  className,
}: {
  tone?: Tone;
  pulse?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cx(
        "inline-block size-1.5 shrink-0 rounded-full",
        dot[tone],
        pulse && "animate-pulse",
        className,
      )}
    />
  );
}
