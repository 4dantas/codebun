import { Skeleton as HeroSkeleton, Spinner as HeroSpinner } from "@heroui/react";
import { cx } from "./cx";

export function Spinner({
  size,
  label,
  className,
}: {
  size?: number;
  label?: string;
  className?: string;
}) {
  return (
    <HeroSpinner
      color="current"
      className={className}
      style={size === undefined ? undefined : { width: size, height: size }}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <HeroSkeleton aria-hidden className={cx(className)} />;
}
