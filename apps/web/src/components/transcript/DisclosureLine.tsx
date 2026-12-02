import { ChevronRightIcon } from "@earendil-works/elanor-icons-react";
import { ProgressiveDisclosure } from "@earendil-works/elanor-react";
import { type ReactNode, type Ref, useState } from "react";
import { useAutoExpandDisclosure } from "./useAutoExpandDisclosure.ts";
import { useInsideWorked } from "./WorkedContext.ts";

export function DisclosureLine({
  ref,
  itemKey,
  wrapClass,
  open,
  live,
  forceOpen,
  onOpenChange,
  icon,
  iconSize = 14,
  chevronPosition = "start",
  hideIconInsideWorked = true,
  summary,
  trailing,
  trailingAction,
  children,
}: {
  readonly ref?: Ref<HTMLDivElement>;
  readonly itemKey?: string;
  readonly wrapClass?: string;
  readonly open?: boolean;
  readonly live?: boolean;
  readonly forceOpen?: boolean;
  readonly onOpenChange?: (nextOpen: boolean) => void;
  readonly icon?: ReactNode;
  readonly iconSize?: number;
  readonly chevronPosition?: "start" | "end";
  readonly hideIconInsideWorked?: boolean;
  readonly summary: ReactNode;
  readonly trailing?: ReactNode;
  readonly trailingAction?: ReactNode;
  readonly children?: ReactNode;
}) {
  const insideWorked = useInsideWorked();
  const controlled = onOpenChange !== undefined;
  const [autoOpen, setAutoOpen] = useAutoExpandDisclosure(Boolean(live), {
    initialOpen: open ?? (Boolean(live) || Boolean(forceOpen)),
    forceOpen,
  });
  const [plainOpen, setPlainOpen] = useState(Boolean(open));

  const useAuto = !controlled && (live !== undefined || forceOpen !== undefined);
  const isOpen = controlled ? Boolean(open) : useAuto ? autoOpen : plainOpen;

  const handleOpenChange = (next: boolean) => {
    if (controlled) onOpenChange(next);
    else if (useAuto) setAutoOpen(next);
    else setPlainOpen(next);
  };

  const chevronAtEnd = chevronPosition === "end";
  const showGlyph = Boolean(icon) && !chevronAtEnd && !(insideWorked && hideIconInsideWorked);

  const triggerNode = (
    <ProgressiveDisclosure.Trigger
      className="ev-proc-trigger"
      data-has-icon={showGlyph ? "true" : undefined}
      data-chevron-end={chevronAtEnd || undefined}
      data-has-trailing={trailing && !trailingAction ? "true" : undefined}
    >
      {!chevronAtEnd && (
        <span className="ev-proc-icon-slot" aria-hidden="true">
          {showGlyph && <span className="ev-proc-glyph">{icon}</span>}
          <ChevronRightIcon width={iconSize} height={iconSize} className="ev-proc-chev" />
        </span>
      )}
      {summary}
      {chevronAtEnd && (
        <ChevronRightIcon
          width={iconSize}
          height={iconSize}
          className="ev-proc-chev ev-proc-chev-end"
          aria-hidden="true"
        />
      )}
      {trailing && !trailingAction && <span className="ev-proc-trailing">{trailing}</span>}
    </ProgressiveDisclosure.Trigger>
  );

  return (
    <ProgressiveDisclosure.Root
      ref={ref}
      className={`ev-proc${wrapClass ? ` ${wrapClass}` : ""}`}
      open={isOpen}
      onOpenChange={handleOpenChange}
      data-item-key={itemKey}
      data-nested={insideWorked || undefined}
      data-chevron-end={chevronAtEnd || undefined}
    >
      {trailingAction ? (
        <div className="ev-proc-row">
          {triggerNode}
          <span className="ev-proc-trailing">
            {trailing}
            {trailingAction}
          </span>
        </div>
      ) : (
        triggerNode
      )}
      {children ? (
        <ProgressiveDisclosure.Panel className="ev-proc-panel">
          <div className="ev-proc-panel-inner">{children}</div>
        </ProgressiveDisclosure.Panel>
      ) : null}
    </ProgressiveDisclosure.Root>
  );
}
