import { Button as HeroButton } from "@heroui/react";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./cx";
import { IconActive } from "./icons";
import type { Side } from "./placement";
import { Spinner } from "./Spinner";
import { Tooltip } from "./Tooltip";

const variants = {
  primary: "primary",
  secondary: "tertiary",
  ghost: "ghost",
  danger: "danger-soft",
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof variants;
  size?: "sm" | "md" | "lg";
  loading?: boolean;
  icon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

function splitEventHandlers(props: Record<string, unknown>) {
  const events: Record<string, unknown> = {};
  const attributes: Record<string, unknown> = {};
  for (const key in props)
    (/^on[A-Z]/.test(key) ? events : attributes)[key] = props[key];
  return { events, attributes };
}

export function Button({
  variant = "secondary",
  size = "md",
  loading,
  icon,
  className,
  children,
  disabled,
  type,
  ref,
  ...rest
}: ButtonProps) {
  const { events, attributes } = splitEventHandlers(rest);
  return (
    <HeroButton
      {...events}
      ref={ref}
      type={type}
      variant={variants[variant]}
      size={size}
      isDisabled={disabled}
      isPending={loading}
      className={className}
      render={(props) => (
        <button
          {...props}
          {...attributes}
          aria-disabled={loading || rest["aria-disabled"] || undefined}
          aria-busy={loading || rest["aria-busy"]}
        />
      )}
    >
      {loading ? <Spinner /> : icon}
      {children}
    </HeroButton>
  );
}

export interface IconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label"
> {
  label: string;
  tooltipSide?: Side;
  size?: "sm" | "md" | "lg";
  active?: boolean;
  loading?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({
  label,
  tooltipSide,
  size = "md",
  active,
  loading,
  className,
  children,
  disabled,
  type,
  ref,
  ...rest
}: IconButtonProps) {
  const { events, attributes } = splitEventHandlers(rest);
  return (
    <Tooltip content={label} side={tooltipSide}>
      <HeroButton
        {...events}
        ref={ref}
        type={type}
        isIconOnly
        variant="ghost"
        size={size}
        isDisabled={disabled}
        isPending={loading}
        className={cx(active && "button--active", className)}
        render={(props) => (
          <button
            {...props}
            {...attributes}
            aria-label={label}
            aria-pressed={active}
            aria-disabled={loading || rest["aria-disabled"] || undefined}
            aria-busy={loading || rest["aria-busy"]}
          />
        )}
      >
        {loading ? (
          <Spinner />
        ) : (
          <IconActive value={!!active}>{children}</IconActive>
        )}
      </HeroButton>
    </Tooltip>
  );
}
