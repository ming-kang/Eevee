import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "../../ui/index.ts";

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
      <Button className="ct-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={13} aria-hidden="true" />
        {label}
      </Button>
      {open && <div className="ct-fold-body">{children}</div>}
    </div>
  );
}
