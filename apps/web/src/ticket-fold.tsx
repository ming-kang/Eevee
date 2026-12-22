import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useViewState } from "./navigation.ts";

export function TicketFold({
  id,
  title,
  initiallyOpen = false,
  children,
}: {
  id: string;
  title: string;
  initiallyOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useViewState(`fold:${id}`, initiallyOpen);
  return (
    <section className="ticket-fold">
      <h3>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight />
          {title}
        </button>
      </h3>
      {open && <div className="ticket-fold-body">{children}</div>}
    </section>
  );
}
