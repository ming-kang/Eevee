import type { ComponentProps, KeyboardEvent, MouseEvent } from "react";

export function opensElsewhere(event: MouseEvent) {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

export function pressOnSpace(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.key !== " " ||
    event.repeat ||
    !(event.target instanceof Element)
  )
    return;
  const link = event.target.closest<HTMLAnchorElement>("a[data-place-link]");
  if (!link) return;
  event.preventDefault();
  link.click();
}

export function PlaceLink({
  href,
  open,
  ...props
}: Omit<ComponentProps<"a">, "onClick" | "onKeyDown"> & {
  href: string;
  open: (event: MouseEvent) => void;
}) {
  return (
    <a
      href={href}
      data-place-link=""
      draggable={false}
      {...props}
      onKeyDown={pressOnSpace}
      onClick={(event) => {
        if (opensElsewhere(event)) return;
        event.preventDefault();
        open(event);
      }}
    />
  );
}
