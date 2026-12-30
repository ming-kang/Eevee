import { type ReactNode, useState } from "react";
import { DisclosureArrow } from "../../ui/DisclosureArrow.tsx";

export function Fold({
  label,
  children,
  className = "",
  reveal,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  reveal?: number;
}) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<number>();
  if (reveal !== shown) {
    setShown(reveal);
    if (reveal) setOpen(true);
  }
  return (
    <div className={`ct-fold ${className}`}>
      <button
        type="button"
        className="ct-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <DisclosureArrow />
        {label}
      </button>
      {open && <div className="ct-fold-body">{children}</div>}
    </div>
  );
}
