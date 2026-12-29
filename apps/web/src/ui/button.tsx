import { type ButtonHTMLAttributes, forwardRef } from "react";
import { Spinner } from "./spinner.tsx";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "ghost" | "subtle" | "outline" | "solid";
  size?: "sm" | "md";
  loading?: boolean;
  danger?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "ghost",
    size = "md",
    loading = false,
    danger,
    className = "",
    type = "button",
    disabled,
    children,
    ...rest
  },
  ref,
) {
  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`ui-button ${className}`}
      data-variant={variant}
      data-size={size}
      data-danger={danger}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
});

export type IconButtonProps = ButtonProps & ({ "aria-label": string } | { title: string });

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { className = "", title, "aria-label": label, children, ...props },
  ref,
) {
  return (
    <Button
      {...props}
      className={`ui-icon ${className}`}
      ref={ref}
      title={title ?? label}
      aria-label={label ?? title}
    >
      {props.loading ? null : children}
    </Button>
  );
});
